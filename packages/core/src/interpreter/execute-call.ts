/**
 * Runs a `call` step: one connection operation through the harness registry's
 * gates, waiting on long operations (spec 35 § Steps). A pending ledger entry
 * is written before the call reaches the server, so a resumed run re-sends with
 * the same idempotency key instead of acting twice (spec 23a § Connection Steps).
 */

import type {
  ConnectionOperationInfo,
  ConnectionTaskState,
  Context,
  StepCall,
} from '@noetic-tools/types';
import { frameworkCast, isNoeticError, NoeticErrorImpl } from '@noetic-tools/types';
import { sameInstance } from '../connections/durability';
import { leavesTaskRunning } from '../connections/gates';
import type { ConnectionCaller, GatedCallOptions } from '../connections/registry-types';
import { ownValue } from '../connections/values';
import { ContextImpl } from '../runtime/context-impl';
import { hashStepInput } from '../runtime/durable/step-ledger';
import type { PendingEntry, StepConnection } from './connection-steps';
import {
  evaluateTarget,
  reconcilePending,
  refuseWitnessAct,
  resolveStepConnection,
  signalOf,
} from './connection-steps';
import {
  openStepCassette,
  persistOutputBlobs,
  recordOutput,
  restoreOutputBlobs,
} from './step-cassette';
import { turnEndingIn } from './turn-ending';

//#region Types

/** Options the interpreter passes in. */
export interface ExecuteCallOptions {
  /** The step's ledger key, from which its idempotency key and pending entry derive. */
  ledgerKey?: string;
  onRecorded(cleanup: (stored: boolean) => Promise<void>): void;
}

/** Internal fields a hydrated JSON `call` node carries. */
interface DocumentCallFields {
  /** `'document'` for a JSON node, so the gates treat it as one. */
  _caller?: ConnectionCaller;
  /** Every operation the document uses on this connection (gate 1). */
  _declaredOps?: ReadonlyArray<string>;
  /** The secrets the node's arguments write out (the only ones the gates let it send). */
  _documentSecrets?: ReadonlyArray<{
    name: string;
    field: string;
  }>;
}

/** One operation about to run, as compared with what an earlier attempt left on record. */
interface CallRequest {
  connection: StepConnection;
  op: string;
  argsHash: string | undefined;
  info: ConnectionOperationInfo | undefined;
}

//#endregion

//#region Helpers

async function resolveArgs<TContext, I, O>(
  step: StepCall<TContext, I, O>,
  input: I,
  ctx: Context<TContext>,
): Promise<unknown> {
  if (typeof step.args === 'function') {
    return await step.args(input, ctx);
  }
  return step.args ?? {};
}

/** True for an operation that must not run twice unasked. */
function hasLastingEffect(info: ConnectionOperationInfo | undefined): boolean {
  return info?.once === true || info?.effects === true;
}

/**
 * An operation with a lasting effect marks its step: a turn resumed under another
 * flow version will not throw that record away unasked (spec 23 § Versions).
 */
function noteLastingEffect(ctx: Context, info: ConnectionOperationInfo | undefined): void {
  if (hasLastingEffect(info) && ctx instanceof ContextImpl) {
    ctx.ledger?.noteEffect(ctx.currentDispatch()?.path);
  }
}

/** The entry a call keeps from just before it is sent until its result is recorded. */
function pendingCall(
  { connection, op, argsHash, info }: CallRequest,
  {
    stepId,
    key,
    prior,
  }: {
    stepId: string;
    key: string;
    prior: PendingEntry | undefined;
  },
): PendingEntry {
  return {
    stepId,
    kind: 'call',
    connection: connection.resolved.name,
    key,
    identity: connection.resolved.identity(),
    ...(prior?.taskId
      ? {
          taskId: prior.taskId,
        }
      : {}),
    ...(connection.resolved.lease
      ? {
          leaseId: connection.resolved.lease.id,
        }
      : {}),
    op,
    argsHash,
    effect: hasLastingEffect(info),
    ...(info?.once === true
      ? {
          once: true,
        }
      : {}),
  };
}

/** How far a call has got: what is on record of it, and whether it only waits by now. */
class CallProgress {
  /** True from just before the call is sent, unless the provider definitely refused it. */
  sent = false;
  private endWait: (() => void) | undefined;

  constructor(
    private readonly ctx: Context,
    private readonly saved: {
      pending: StepConnection['pending'];
      entry: PendingEntry;
    },
    /** The long operation this call waits for, once the provider has named it. */
    public taskId: string | undefined,
  ) {}

  async sending(): Promise<void> {
    await this.saved.pending?.write(this.saved.entry);
    this.sent = true;
  }

  async refused(): Promise<void> {
    await this.saved.pending?.clear();
    this.sent = false;
  }

  async taskStarted(taskId: string): Promise<void> {
    await this.saved.pending?.write({
      ...this.saved.entry,
      taskId,
    });
    this.taskId = taskId;
    this.markWaiting();
  }

  /** The long operation is over without a result, which waiting for it once more cannot change. */
  async taskFailed(): Promise<void> {
    await this.saved.pending?.write({
      ...this.saved.entry,
      taskId: this.taskId,
      failed: true,
    });
  }

  /** The call failed and left nothing behind, so the next attempt owes this one nothing. */
  async failed(): Promise<void> {
    if (!this.saved.entry.effect) {
      await this.saved.pending?.clear().catch(() => undefined);
    }
  }

  /**
   * Once the long operation has an id on record the step only waits for it, and a
   * parked turn can come back for it (spec 23 § Parked turns).
   */
  markWaiting(): void {
    if (this.endWait || !(this.ctx instanceof ContextImpl) || !this.saved.pending) {
      return;
    }
    this.endWait = this.ctx.ledger?.parking.wait(
      this.ctx.currentDispatch()?.path,
      Number.POSITIVE_INFINITY,
      {
        key: this.taskId,
      },
    );
  }

  /** The state of the long operation. One that is over is about to give its result. */
  taskState(state: ConnectionTaskState): void {
    if (state !== 'working' && state !== 'input_required') {
      this.stopWaiting();
      return;
    }
    if (this.taskId !== undefined && this.ctx instanceof ContextImpl) {
      this.ctx.ledger?.parking.hear(this.taskId, {
        id: state,
      });
    }
  }

  stopWaiting(): void {
    this.endWait?.();
  }
}

function unknownOutcome(
  { connection, op }: CallRequest,
  key: string,
  retry?: 'same-key' | 'task',
): NoeticErrorImpl {
  return new NoeticErrorImpl({
    kind: 'connection_outcome_unknown',
    connection: connection.resolved.name,
    op,
    key,
    retry,
  });
}

/**
 * Checks what an earlier attempt left on record of this call.
 *
 * @throws `NoeticErrorImpl` `connection_outcome_unknown` when it may have acted and cannot be picked up.
 */
function assertResumable(request: CallRequest, saved: PendingEntry | undefined): void {
  const { connection, info } = request;
  if (connection.pending?.unreadable) {
    throw unknownOutcome(request, connection.idempotencyKey);
  }
  if (!saved) {
    return;
  }
  const mayHaveActed = hasLastingEffect(info) || saved.effect;
  if (mayHaveActed && !canResume(request, saved)) {
    throw unknownOutcome(request, saved.key);
  }
}

function canResume({ connection, op, argsHash, info }: CallRequest, saved: PendingEntry): boolean {
  const { resolved } = connection;
  if (saved.connection !== resolved.name) {
    return false;
  }
  const identity = resolved.identity();
  const sameTask =
    saved.taskId !== undefined &&
    (saved.op === undefined || saved.op === op) &&
    (saved.argsHash === undefined || saved.argsHash === argsHash) &&
    saved.identity.surface === identity.surface &&
    resolved.awaitTask !== undefined;
  return (
    sameTask ||
    (info?.once === true &&
      saved.op === op &&
      saved.argsHash !== undefined &&
      saved.argsHash === argsHash &&
      sameInstance(saved.identity, identity))
  );
}

/** What to throw for a failed call: its own error, or that nobody knows whether it acted. */
function callFailure({
  error,
  key,
  request,
  progress,
  aborted,
}: {
  error: unknown;
  key: string;
  request: CallRequest;
  progress: CallProgress;
  aborted: boolean;
}): unknown {
  const { connection, info, argsHash } = request;
  const failure = isNoeticError(error) ? error.noeticError : undefined;
  const code = failure?.kind === 'connection_failed' ? failure.error.code : undefined;
  const hasTask = progress.taskId !== undefined;
  if (hasTask && code === 'not_found') {
    return unknownOutcome(request, key);
  }
  if (aborted || turnEndingIn(error)) {
    return error;
  }
  if (hasTask) {
    return !failure || code === 'unavailable'
      ? unknownOutcome(request, key, connection.pending ? 'task' : undefined)
      : error;
  }
  if (!progress.sent || !hasLastingEffect(info)) {
    return error;
  }
  const canRetry =
    connection.pending !== undefined && info?.once === true && argsHash !== undefined;
  return unknownOutcome(request, key, canRetry ? 'same-key' : undefined);
}

/** Whether the long operation is over: it failed, or was cancelled for a question nobody answered. */
function saysTaskFailed(error: unknown): boolean {
  const kind = isNoeticError(error) ? error.noeticError.kind : undefined;
  return kind === 'connection_failed' || kind === 'connection_input_required';
}

//#endregion

//#region Public API

/**
 * Executes a `call` step and returns the operation's output.
 *
 * @throws `NoeticConfigError` `CONNECTION_UNKNOWN`, `CONNECTION_UNSATISFIED`, `CONNECTION_NOT_ALLOWED` or `CONNECTION_INVALID` from resolution.
 * @throws `NoeticErrorImpl` `steering_denied` when a gate refuses, or `connection_failed`, `connection_unavailable`, `connection_ref_invalid`, `connection_secret_refused`, `connection_input_required`, `connection_resume_refused`.
 */
export async function executeCall<TContext, I, O>(
  step: StepCall<TContext, I, O>,
  input: I,
  ctx: Context<TContext>,
  options: ExecuteCallOptions,
): Promise<O> {
  const baseCtx = frameworkCast<Context>(ctx);
  const target = await evaluateTarget(step.connection, input, ctx, step.id);
  const args = await resolveArgs(step, input, ctx);
  const { cassette, recorded } = openStepCassette({
    ctx: baseCtx,
    stepId: step.id,
    kind: 'call',
    segment: 'call',
    connections: [
      target.name,
    ],
    request: {
      connection: target.name,
      op: step.op,
      args,
    },
  });
  if (cassette && recorded) {
    await restoreOutputBlobs(cassette, recorded.output);
    return frameworkCast<O>(recorded.output);
  }

  const connection = await resolveStepConnection({
    ctx: baseCtx,
    stepId: step.id,
    target,
    use: {
      op: step.op,
    },
    ledgerKey: options.ledgerKey,
  });
  refuseWitnessAct(baseCtx, connection.resolved, step.op);
  const info = ownValue(connection.resolved.manifest.operations, step.op);
  noteLastingEffect(baseCtx, info);
  const signal = signalOf(baseCtx);
  const request: CallRequest = {
    connection,
    op: step.op,
    argsHash: hashStepInput(args),
    info,
  };
  const prior = await reconcilePending(connection, signal, {
    ctx: baseCtx,
    check: (saved) => assertResumable(request, saved),
  });
  const key = prior?.key ?? connection.idempotencyKey;
  const progress = new CallProgress(
    baseCtx,
    {
      pending: connection.pending,
      entry: pendingCall(request, {
        stepId: step.id,
        key,
        prior,
      }),
    },
    prior?.taskId,
  );
  options.onRecorded(async (stored) => {
    if (stored) {
      await connection.pending?.clear().catch(() => undefined);
    }
  });
  const document = frameworkCast<DocumentCallFields>(step);
  const callOptions: GatedCallOptions = {
    signal,
    caller: document._caller ?? 'step',
    idempotencyKey: key,
    stepId: step.id,
    declaredOps: document._declaredOps ?? [
      step.op,
    ],
    ...(document._documentSecrets
      ? {
          documentSecrets: document._documentSecrets,
        }
      : {}),
    ctx: baseCtx,
    beforeSend: () => progress.sending(),
    onRefused: () => progress.refused(),
    onTaskStarted: (taskId) => progress.taskStarted(taskId),
    onTask: ({ state }) => progress.taskState(state),
  };
  if (prior?.taskId) {
    progress.markWaiting();
  }
  // A previous attempt's long operation is waited on, not started again (spec 35 § Durability).
  let output: unknown;
  try {
    output =
      prior?.taskId && connection.resolved.awaitTask
        ? await connection.resolved.awaitTask(prior.taskId, step.op, callOptions)
        : await connection.resolved.call(step.op, args, callOptions);
  } catch (error) {
    const failure = callFailure({
      error,
      key,
      request,
      progress,
      aborted: signal.aborted,
    });
    const isOver = signal.aborted ? !leavesTaskRunning(baseCtx) : saysTaskFailed(failure);
    if (progress.taskId !== undefined && isOver) {
      // Only what a retry may do depends on it, so the call's own error comes first.
      await progress.taskFailed().catch(() => undefined);
    }
    if (failure === error && !signal.aborted && progress.taskId === undefined) {
      await progress.failed();
    }
    throw failure;
  } finally {
    progress.stopWaiting();
  }
  if (cassette) {
    const { sensitive } = await persistOutputBlobs(cassette, output);
    if (!sensitive) {
      recordOutput(cassette, {
        output,
        ...(hasLastingEffect(info) && {
          effect: true,
        }),
        connections: [
          connection.resolved.name,
        ],
      });
    }
  }
  return frameworkCast<O>(output);
}

//#endregion
