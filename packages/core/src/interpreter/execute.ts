import type { ContextData, LayerStateStore } from '@noetic-tools/context';
import { layerStateId } from '@noetic-tools/context';
import type { AgentHooks, Context, Item, Step, StorageAdapter } from '@noetic-tools/types';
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
import {
  isCassetteTainted,
  normalizeLayerStateExecId,
  reapplyCassetteSideChannels,
} from '../runtime/durable/cassette-helpers';
import type { CassetteLayerWrite } from '../runtime/durable/cassette-policy';
import {
  deepEqualStructural,
  fingerprintRequest,
  safeCloneState,
} from '../runtime/durable/cassette-policy';
import {
  loadAcceptedNamespace,
  markNamespaceState,
  publishNamespaceState,
  recordNamespaceState,
  replayNamespaceState,
  rewindNamespaceState,
  snapshotNamespace,
} from '../runtime/durable/namespace-checkpoints';
import type { StepLedger } from '../runtime/durable/step-ledger';
import { REPLAY_KEY_PREFIX } from '../runtime/durable/step-ledger';
import { harnessInternal } from '../util/harness-internals';
import { allowCustomItems, appendReplayed, beginEmitItems, emitStepItems } from './emit-items';
import { retryStep } from './execute-run-code';
import type { RecordedCleanup } from './step-kind-dispatch';
import { dispatchStepKind, executeLocally } from './step-kind-dispatch';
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

function stepEventData<TContext, I, O>(
  step: Step<TContext, I, O>,
  broadcaster: EventSink | undefined,
) {
  const invocationId = step.kind === 'decide' && broadcaster ? crypto.randomUUID() : undefined;
  return {
    stepId: step.id,
    kind: step.kind,
    ...(invocationId && {
      invocationId,
    }),
  };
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
 * Resume path: when a previous run recorded this exact step at `ledgerKey` on the same
 * input, replay its output instead of re-running, put the items it appended back on
 * `stepCtx`'s item log, and emit `step_replayed`. Returns `{ hit: false }` when there
 * is nothing to replay so the caller dispatches the step normally.
 *
 * The items go back through `stepCtx` so the lanes above it note them too: a parent
 * that completes on this resumed run records everything beneath it, replayed or not.
 */
function replayFromLedger<TContext, I, O>(opts: {
  ledger: StepLedger | undefined;
  ledgerKey: string | undefined;
  inputHash: string | undefined;
  positionalPath: string | undefined;
  step: Step<TContext, I, O>;
  stepCtx: Context<TContext>;
  broadcaster: EventSink | undefined;
  agentName: string;
}):
  | {
      hit: true;
      output: O;
      runs: number | undefined;
      restored: Promise<void>[];
    }
  | {
      hit: false;
    } {
  const { ledger, ledgerKey, inputHash, positionalPath, step, stepCtx, broadcaster, agentName } =
    opts;
  if (!ledger || ledgerKey === undefined || ledger.isEmpty) {
    return {
      hit: false,
    };
  }
  const impl = asContextImpl(frameworkCast<Context>(stepCtx));
  const replayed = ledger.take(
    ledgerKey,
    {
      id: step.id,
      kind: step.kind,
      inputHash,
      contextNamespace: stepCtx.contextNamespace,
      namespaceOwner: impl?.namespacePath(),
    },
    positionalPath,
  );
  if (!replayed) {
    return {
      hit: false,
    };
  }
  const items = parseRecordedItems(stepCtx, replayed.items ?? []);
  if (!items) {
    return {
      hit: false,
    };
  }
  const seq = ledger.sequenceOf(ledgerKey);
  const display = appendReplayed(stepCtx, {
    items,
    displayItems: parseRecordedItems(stepCtx, replayed.displayItems ?? []) ?? [],
    emitted: replayed.streamed ?? [],
    namespaces: replayed.itemNamespaces,
  });
  const namespaceState =
    impl && replayed.namespaceState && seq !== undefined
      ? replayNamespaceState(impl, replayed.namespaceState, seq)
      : undefined;
  emitFrameworkEvent({
    broadcaster,
    agentName,
    eventType: 'step_replayed',
    data: {
      stepId: step.id,
      kind: step.kind,
    },
  });
  return {
    hit: true,
    output: frameworkCast<O>(replayed.output),
    runs: replayed.runs,
    restored: [
      display,
      namespaceState,
    ].filter((task) => task !== undefined),
  };
}

/**
 * Recorded items, parsed through the context's item schemas, or null when one no longer
 * parses — a registry that changed since the run was recorded. The step then runs fresh
 * rather than half-replaying its history.
 */
function parseRecordedItems<TContext>(ctx: Context<TContext>, raw: unknown[]): Item[] | null {
  if (raw.length === 0) {
    return [];
  }
  try {
    return frameworkCast<Context>(ctx).itemSchemas?.parseMany(raw) ?? frameworkCast<Item[]>(raw);
  } catch {
    return null;
  }
}

/**
 * Record a completed step's output, input hash, and the items it appended, so a resumed
 * run replays this step rather than re-executing it. A no-op without a ledger or ledger
 * key. Only successes reach here — a step that threw skips this call in `execute` and
 * runs again on resume.
 */
async function recordToLedger<TContext, I, O>(opts: {
  ledger: StepLedger | undefined;
  ledgerKey: string | undefined;
  inputHash: string | undefined;
  lane: ContextImpl | null;
  /** The dispatch's positional path, where what ran beneath it recorded. */
  positionalPath: string | undefined;
  step: Step<TContext, I, O>;
  output: O;
  /** Body runs of a JSON workflow loop, for `$runs` on replay. */
  runs: number | undefined;
}): Promise<boolean> {
  const { ledger, ledgerKey, inputHash, lane, positionalPath, step, output, runs } = opts;
  lane?.sealNamedState();
  const namespaceState =
    lane && (lane.contextNamespace !== undefined || lane.namespaceStates()?.size)
      ? await recordNamespaceState(lane)
      : undefined;
  if (!ledger || ledgerKey === undefined || lane?.namespaceStateMissing()) {
    if (lane && namespaceState) {
      lane.skipNamespaceState();
      await publishNamespaceState(lane, namespaceState);
    }
    if (lane?.contextNamespace !== undefined) {
      await verifyUnrecordedWriter(lane);
    }
    lane?.acceptNamedItems();
    return false;
  }
  const items = lane?.appendedItems() ?? [];
  const streamed = lane?.emittedIndices() ?? [];
  const itemNamespaces = lane?.itemNamespaces();
  const displayItems = lane?.displayItems();
  const stored = await ledger.record(
    {
      path: ledgerKey,
      stepId: step.id,
      kind: step.kind,
      output,
      inputHash,
      contextNamespace: lane?.contextNamespace,
      ...(namespaceState && {
        namespaceState,
      }),
      ...(items.length > 0
        ? {
            items,
            ...(itemNamespaces?.some((name) => name !== null) && {
              itemNamespaces,
            }),
          }
        : {}),
      ...(streamed.length > 0
        ? {
            streamed,
          }
        : {}),
      ...(displayItems?.length && {
        displayItems,
      }),
      ...(runs === undefined
        ? {}
        : {
            runs,
          }),
      completedAt: new Date().toISOString(),
    },
    positionalPath,
    namespaceState || displayItems?.length ? lane?.writerGuard() : undefined,
  );
  const seq = ledger.sequenceOf(ledgerKey);
  if (stored) {
    lane?.acceptNamedItems();
  }
  if (lane && namespaceState) {
    await publishNamespaceState(lane, namespaceState);
    if (stored && seq !== undefined) {
      markNamespaceState(lane, namespaceState, seq);
    } else {
      lane.skipNamespaceState();
      if (lane.contextNamespace !== undefined) {
        await verifyUnrecordedWriter(lane);
      }
      lane.acceptNamedItems();
    }
  }
  /* A positional record prunes what recorded beneath it. A `key:` record sits at no
   * position, so the rounds and child steps that recorded under this dispatch's path
   * are dropped here: the step now replays from its key, and nothing reads them. */
  if (stored && ledgerKey.startsWith(REPLAY_KEY_PREFIX) && positionalPath) {
    await ledger.dropWithin(positionalPath, ledgerKey);
  }
  return stored;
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
    return executeStep(step, input, ctx);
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
  // Depth guard — classified as step_failed (not budget_exceeded) because depth
  // is a structural safety limit, not a user-configurable budget field.
  if (ctx.depth >= MAX_DEPTH) {
    throw new NoeticErrorImpl({
      kind: 'step_failed',
      stepId: step.id,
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

  // Increment step count
  if (isMutableContext(baseCtx)) {
    baseCtx.stepCount = (baseCtx.stepCount || 0) + 1;
  }

  // Emit step_started framework event (respects step.emit option)
  const broadcaster = getBroadcaster(baseCtx);
  const agentName = baseCtx.harness.config.name;
  const startedData = stepEventData(step, broadcaster);
  const emit = emitOn(resolveStepEmit(step), baseCtx);
  if (shouldEmit(emit, 'step_started', startedData)) {
    emitFrameworkEvent({
      broadcaster,
      agentName,
      eventType: 'step_started',
      data: startedData,
    });
  }

  /* Register the step as in flight, so a checkpoint records it in the frontier, and
   * run it on its own lane: a view of the context that carries this dispatch's path.
   * Steps this step dispatches hang under that path, so concurrent dispatches on one
   * context cannot interleave each other's paths. Steps with empty ids stay on the
   * caller's lane — they are not reattachable by id and add no path segment. */
  const impl = asContextImpl(baseCtx);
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
  const frame = {
    stepId: step.id,
    input,
  };
  const lane = impl && step.id.length > 0 ? impl.enterStep(frame, step.kind, namespace) : null;
  const stepCtx = lane ? frameworkCast<Context<TContext>>(lane) : ctx;

  /* Resume: a previous run that completed this exact step replays its recorded
   * output instead of re-running it. `ledgerKey`/`ledger` are captured before
   * dispatch and reused by the record below. */
  // Before replay: a recorded entry may hold this step's custom items.
  allowCustomItems(step, stepCtx);
  const ledgerKey = resolveLedgerKey(step, input, stepCtx);
  const pinned = lane && pinAroundStep(lane, ledgerKey, step.kind);
  if (pinned) {
    await pinned.catch((error: unknown) => {
      lane?.leaveStep(frame);
      throw error;
    });
  }
  if (ledgerKey === undefined) {
    lane?.skipLedger();
  }
  const inputHash = ledgerKey === undefined ? undefined : lane?.currentDispatch()?.inputHash;
  const positionalPath = lane?.currentDispatch()?.path;
  const ledger = impl?.ledger;
  const replay = replayFromLedger({
    ledger,
    ledgerKey,
    inputHash,
    positionalPath,
    step,
    stepCtx,
    broadcaster,
    agentName,
  });
  if (replay.hit) {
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
    publishStepOutput(step, baseCtx, replay.output);
    if (replay.runs !== undefined) {
      recordLoopRuns(baseCtx, step, replay.runs);
    }
    return replay.output;
  }

  // Parking needs to know which steps are in flight (spec 23 § Parked turns).
  const leaveParking = ledger?.parking.enter(lane?.currentDispatch()?.path);
  const prior = ledgerKey === undefined ? undefined : ledger?.sequenceOf(ledgerKey);
  const hasReceipt = () => ledgerKey !== undefined && ledger?.sequenceOf(ledgerKey) !== prior;
  let accepted = false;
  try {
    const hooks = stepHooksOf(baseCtx);
    const hookStep = frameworkCast<Step>(step);
    const hookCtx = frameworkCast<Context>(stepCtx);
    let result: O;
    let cleanup: RecordedCleanup | undefined;
    let undo: (() => Promise<void>) | undefined;
    try {
      if (namespace !== undefined && lane) {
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
          invocationId: startedData.invocationId,
          onRecorded: (release) => {
            const prior = cleanup;
            cleanup = prior
              ? async (stored, failed) => {
                  await prior(stored, failed);
                  await release(stored, failed);
                }
              : release;
          },
          executeStep: (s, i, c) => execute(s, i, c),
        });
      result = await dispatchWithRetry({
        step,
        ctx: stepCtx,
        lane,
        dispatch,
        async release() {
          await cleanup?.(false, true);
          cleanup = undefined;
        },
      });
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
      await cleanup?.(false, true);
      await undo?.();
      throw error;
    } finally {
      lane?.leaveStep(frame);
    }

    const emitCompleted = () => {
      if (shouldEmit(emit, 'step_completed', startedData)) {
        emitFrameworkEvent({
          broadcaster,
          agentName,
          eventType: 'step_completed',
          data: startedData,
        });
      }
    };
    if (namespace === undefined) {
      emitCompleted();
    }

    /* Record the completed step so a resumed run replays this output rather than
     * re-running the step. Only successes are recorded: a step that threw must run
     * again. */
    let stored = false;
    try {
      assertNamedRunning(lane);
      stored = await recordToLedger({
        ledger,
        ledgerKey,
        inputHash,
        lane,
        positionalPath,
        step,
        output: result,
        runs: step.kind === 'loop' ? loopRuns(baseCtx, step) : undefined,
      });
      accepted = true;
    } catch (error) {
      if (!hasReceipt()) {
        await undo?.();
      }
      throw error;
    } finally {
      await cleanup?.(stored, false);
    }
    if (namespace !== undefined) {
      assertNamedRunning(lane);
      publishStepOutput(step, baseCtx, result);
      emitCompleted();
    }

    /* Durability boundary (spec 23): snapshot after each completed step, so a crash
     * lands on a checkpoint that includes the item-log and layer-state mutations this
     * step produced. A no-op unless the harness has a CheckpointStore, and a failing
     * save is logged rather than thrown — durability must never fail a good step. */
    await baseCtx.checkpoint();

    return result;
  } finally {
    if (!accepted && !hasReceipt()) {
      lane?.releaseDispatch();
    }
    drains?.release(frameworkCast<Context>(stepCtx));
    leaveParking?.();
  }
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

function assertNamedRunning(ctx: ContextImpl | null): void {
  if (ctx?.contextNamespace !== undefined && ctx.aborted) {
    throw new NoeticErrorImpl({
      kind: 'cancelled',
      reason: ctx.abortReason ?? 'context aborted',
    });
  }
}

/** Retention and durable:false can leave the step without a fenced receipt. */
async function verifyUnrecordedWriter(ctx: ContextImpl): Promise<void> {
  assertNamedRunning(ctx);
  const ledger = ctx.ledger;
  if (ledger?.writerTerm === undefined) {
    return;
  }
  const { storage } = frameworkCast<{
    storage?: StorageAdapter;
  }>(ctx.harness.config);
  const guard = ctx.writerGuard();
  if (!guard.check(await storage?.get(guard.key))) {
    await ledger.verifyHeld();
    throw new NoeticErrorImpl({
      kind: 'cancelled',
      reason: 'named writer cancelled',
    });
  }
}

function snapshotAncestorLayerStates(ctx: ContextImpl): Map<string, unknown> {
  const out = new Map<string, unknown>();
  const store =
    'layerStateStore' in ctx.harness
      ? frameworkCast<LayerStateStore>(ctx.harness.layerStateStore)
      : undefined;
  if (!store) {
    return out;
  }
  for (let cur: Context | null = ctx; cur !== null; cur = cur.parent) {
    const execId = layerStateId(cur);
    for (const layer of cur.layers ?? []) {
      const val = store.get(execId, layer.id);
      const cloned = safeCloneState(val);
      out.set(`${execId}\0${layer.id}`, cloned.ok ? cloned.value : val);
    }
  }
  return out;
}

function diffAncestorLayerStates(
  ctx: ContextImpl,
  before: Map<string, unknown>,
): CassetteLayerWrite[] {
  const writes: CassetteLayerWrite[] = [];
  const store =
    'layerStateStore' in ctx.harness
      ? frameworkCast<LayerStateStore>(ctx.harness.layerStateStore)
      : undefined;
  if (!store) {
    return writes;
  }
  for (let cur: Context | null = ctx; cur !== null; cur = cur.parent) {
    const execId = layerStateId(cur);
    for (const layer of cur.layers ?? []) {
      const after = store.get(execId, layer.id);
      const prev = before.get(`${execId}\0${layer.id}`);
      if (!deepEqualStructural(prev, after)) {
        const cloned = safeCloneState(after);
        writes.push({
          executionId: normalizeLayerStateExecId(execId, ctx),
          layerId: layer.id,
          state: cloned.ok ? cloned.value : after,
        });
      }
    }
  }
  return writes;
}

function dispatchWithRetry<TContext, I, O>({
  step,
  ctx,
  lane,
  dispatch,
  release,
}: {
  step: Step<TContext, I, O>;
  ctx: Context<TContext>;
  lane: ContextImpl | null;
  dispatch: () => Promise<O>;
  release: () => Promise<void>;
}): Promise<O> {
  const retry = step.execution?.retry;
  // runCode shares the attempt budget between launch and its local body.
  if (!retry || step.kind === 'runCode') {
    return dispatch();
  }
  const cassetteTurn = lane?.cassetteTurn;
  const cassetteActive = cassetteTurn !== undefined && lane?.cassetteCollector === undefined;
  const stepPath = lane?.currentPath() ?? '';

  // On replay, reapply any recorded retry#<k> side-channel folds before attempt 0 runs.
  const preloadedRetryKeys: string[] = [];
  if (cassetteActive && cassetteTurn.recorded && !isCassetteTainted(lane!)) {
    const prefix = `${stepPath}/retry#`;
    const retryKeys = Object.keys(cassetteTurn.recorded.entries)
      .filter((k) => k.startsWith(prefix))
      .sort((a, b) => Number(a.slice(prefix.length)) - Number(b.slice(prefix.length)));
    for (const rk of retryKeys) {
      const entry = cassetteTurn.recorded.entries[rk];
      if (entry) {
        cassetteTurn.readPaths.add(rk);
        preloadedRetryKeys.push(rk);
        reapplyCassetteSideChannels({
          ctx: lane!,
          entry,
        });
      }
    }
  }

  let rewind: (() => Promise<void>) | undefined;
  let itemStart = 0;
  let beforeLayers: Map<string, unknown> | undefined;
  let beforeCwd:
    | {
        cwd: string;
        previousCwd?: string;
      }
    | undefined;
  let beforeMeta: unknown;
  const currentRetryKeys = new Set<string>();

  return retryStep({
    stepId: step.id,
    ctx,
    retry,
    run: async (attempt) => {
      if (attempt === 0 && retry.maxAttempts > 1 && lane?.contextNamespace !== undefined) {
        rewind = await markNamedAttempt(lane);
      }
      await release();
      if (attempt > 0) {
        await rewind?.();
        if (cassetteActive && lane) {
          lane.resetBoundaryOrdinals();
          for (const rk of preloadedRetryKeys) {
            if (!currentRetryKeys.has(rk)) {
              cassetteTurn.readPaths.delete(rk);
            }
          }
          cassetteTurn.dropSubtree(stepPath, false, (key) => currentRetryKeys.has(key));
          if (lane.contextNamespace === undefined) {
            const appendedItems = lane.itemLog.items.slice(itemStart);
            const layerWrites = beforeLayers ? diffAncestorLayerStates(lane, beforeLayers) : [];
            const cwdChanged =
              beforeCwd !== undefined &&
              (lane.cwdState.cwd !== beforeCwd.cwd ||
                lane.cwdState.previousCwd !== beforeCwd.previousCwd);
            const metaChanged = !deepEqualStructural(beforeMeta, lane.lastStepMeta);
            if (appendedItems.length > 0 || layerWrites.length > 0 || cwdChanged || metaChanged) {
              const retryPath = `${stepPath}/retry#${attempt}`;
              const req = {
                attempt,
              };
              currentRetryKeys.add(retryPath);
              cassetteTurn.record({
                path: retryPath,
                stepId: step.id,
                kind: 'retry',
                request: req,
                requestHash: fingerprintRequest(req),
                output: null,
                ...(layerWrites.length > 0 && {
                  layerWrites,
                }),
                ...(metaChanged &&
                  lane.lastStepMeta !== undefined && {
                    lastStepMeta: lane.lastStepMeta,
                  }),
                ...(cwdChanged && {
                  cwd: {
                    cwd: lane.cwdState.cwd,
                    ...(lane.cwdState.previousCwd !== undefined && {
                      previousCwd: lane.cwdState.previousCwd,
                    }),
                  },
                }),
                ...(appendedItems.length > 0 && {
                  appendedItems,
                }),
              });
            }
          }
        }
      }
      if (cassetteActive && lane && lane.contextNamespace === undefined) {
        itemStart = lane.itemLog.items.length;
        beforeLayers = snapshotAncestorLayerStates(lane);
        beforeCwd = {
          cwd: lane.cwdState.cwd,
          ...(lane.cwdState.previousCwd !== undefined && {
            previousCwd: lane.cwdState.previousCwd,
          }),
        };
        beforeMeta = lane.lastStepMeta;
      }
      return dispatch();
    },
  });
}

async function markNamedAttempt(ctx: ContextImpl): Promise<() => Promise<void>> {
  const state = await snapshotNamespace(ctx);
  const items = ctx.markNamedItems();
  return async () => {
    items();
    await rewindNamespaceState(ctx, state);
  };
}

async function stageNamedStep(lane: ContextImpl): Promise<(() => Promise<void>) | undefined> {
  if (lane.contextNamespace === undefined) {
    return undefined;
  }
  primeNamedHistory(lane);
  await loadAcceptedNamespace(lane);
  await harnessInternal<(ctx: ContextImpl) => Promise<void>>(
    lane.harness,
    'initLayerNamespace',
  )?.(lane);
  assertNamedRunning(lane);
  const state = await snapshotNamespace(lane);
  lane.stageNamedItems();
  return () => {
    lane.closeNamedItems();
    return rewindNamespaceState(lane, state);
  };
}

function primeNamedHistory(ctx: ContextImpl): void {
  const owner = ctx.namespacePath();
  for (const [, entry] of ctx.ledger?.acceptedHistory() ?? []) {
    if (entry.namespaceState?.owner !== owner || !entry.itemNamespaces) {
      continue;
    }
    const items = parseRecordedItems(ctx, entry.items ?? []);
    if (!items) {
      continue;
    }
    for (const [i, item] of items.entries()) {
      const named = entry.itemNamespaces[i];
      if (named) {
        ctx.putNamedHistory(named, item, true);
      }
    }
  }
}
