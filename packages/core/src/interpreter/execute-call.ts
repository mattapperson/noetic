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
  NoeticError,
  StepCall,
} from '@noetic-tools/types';
import { frameworkCast, isNoeticError, NoeticErrorImpl } from '@noetic-tools/types';
import { sameInstance } from '../connections/durability';
import { isDeclaredLasting } from '../connections/gates';
import type { ConnectionCaller, GatedCallOptions } from '../connections/registry-types';
import { ownValue } from '../connections/values';
import { assertRecording, assertRunning, ContextImpl } from '../runtime/context-impl';
import type { LeftAction } from '../runtime/durable/left-actions';
import type { LeftFor, StepLedger } from '../runtime/durable/step-ledger';
import {
  hashStepInput,
  notBegun,
  operationHash,
  questionOf,
  tidyUp,
} from '../runtime/durable/step-ledger';
import { heldArgsHash, shownArgs } from '../runtime/held-calls';
import { canWaitForPerson, howToSettle, waitForAnswer } from '../runtime/tool-approval';
import { toolNameOf } from '../util/tool-name';
import { SteeringAction } from './action-types';
import type { PendingEntry, StepConnection } from './connection-steps';
import {
  evaluateTarget,
  idempotencyKeyFor,
  reconcilePending,
  refuseWitnessAct,
  resolveStepConnection,
  signalOf,
} from './connection-steps';
import type { StepCassette } from './step-cassette';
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
  args: unknown;
  argsHash: string | undefined;
  info: ConnectionOperationInfo | undefined;
}

/** The same call as a step made elsewhere: it failed since and the call can be sent again, or it is done. */
interface RetriedCall {
  readonly action: LeftFor;
  readonly key: string;
}

type UnknownOutcome = Extract<
  NoeticError,
  {
    kind: 'connection_outcome_unknown';
  }
>;

//#endregion

//#region Helpers

/**
 * What tells the call that the step makes from others of its connection, before it runs. None if a
 * function gives its arguments or its connection, which can start steps of its own. `ledger` then knows
 * by it what a person was asked about the call.
 */
export function operationHashOf<TContext, I, O>(
  { id, connection, op, args }: StepCall<TContext, I, O>,
  ledger: StepLedger | undefined,
): string | undefined {
  if (typeof args === 'function' || typeof connection === 'function') {
    return undefined;
  }
  const given = args ?? {};
  const name = typeof connection === 'string' ? connection : connection.name;
  const call = operationHash({
    connection: name,
    op,
    argsHash: hashStepInput(given),
  });
  ledger?.knowAs(id, {
    asked: heldArgsHash(toolNameOf(name, op), given),
    call,
  });
  return call;
}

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

/** What tells the call in `request` from any other: see `operationHash`. */
const requestHash = ({ connection, op, argsHash }: CallRequest): string =>
  operationHash({
    connection: connection.resolved.name,
    op,
    argsHash,
  });

/** True for an operation that must not run twice unasked (`once`, `effects`, or `destructiveHint`). */
const hasLastingEffect = isDeclaredLasting;

/**
 * An operation with a lasting effect marks its step: a turn resumed under another
 * flow version will not throw that record away unasked (spec 23 § Versions).
 */
function noteLastingEffect(ctx: Context, request: CallRequest): void {
  if (hasLastingEffect(request.info) && ctx instanceof ContextImpl) {
    ctx.ledger?.noteEffect(ctx.currentDispatch()?.path, {
      call: requestHash(request),
    });
  }
}

/**
 * Asks a person about an action that is not this call, in a run that is no turn: no decision about a
 * turn could settle it. Without an answer that it is another one, the call does not go out.
 *
 * @throws `NoeticErrorImpl` `connection_outcome_unknown` if the answer is no, or if nobody hears of the
 *   question: the run ends then, and one that comes after the answer goes on with it.
 * @returns The result, if the person says that this is the action and gives it.
 */
async function askAbout(
  ctx: ContextImpl,
  request: CallRequest,
  left: LeftFor,
): Promise<RetriedCall | undefined> {
  const { connection, op, args } = request;
  const key = left.key ?? idempotencyKeyFor(ctx, '', left.place);
  const question = questionOf(left);
  const at = {
    harness: ctx.harness,
    ctx,
  };
  const { resolution } = await waitForAnswer(
    at,
    {
      name: toolNameOf(connection.resolved.name, op),
      args,
      reason: 'outcome',
      ...question,
    },
    canWaitForPerson(at)
      ? undefined
      : {
          unanswered: () => {
            ctx.ledger?.actions.unask(left);
            return unknownOutcome(request, key, {
              howToSettle: howToSettle(ctx, question.callId),
            });
          },
        },
  );
  if (resolution?.hasOutput) {
    const own = {
      place: placeOf(ctx),
      call: requestHash(request),
      key,
    };
    // First: a run that is cut off here has the answer on record, and does not ask again.
    await ctx.ledger?.keepDone(
      {
        ...own,
        about: left,
      },
      resolution.output,
    );
    await ctx.ledger?.claim(left, own, {
      isOwn: true,
    });
    return {
      action: {
        ...left,
        result: {
          output: resolution.output,
        },
      },
      key,
    };
  }
  if (resolution?.action !== SteeringAction.Allow) {
    throw unknownOutcome(request, key);
  }
  await ctx.ledger?.pass(left);
  return undefined;
}

/** What the call can be of what is on record, or what a person said that it is, in a run that is no turn. */
async function foundCall(
  ctx: ContextImpl,
  request: CallRequest,
): Promise<LeftFor | RetriedCall | undefined> {
  const name = toolNameOf(request.connection.resolved.name, request.op);
  for (;;) {
    const left = await ctx.ledger?.leftAction(
      {
        place: ctx.currentPath(),
        calls: [
          requestHash(request),
        ],
        asked: heldArgsHash(name, request.args),
        byOrder: ctx.flowPath(),
        name,
        keyAt: (place) => idempotencyKeyFor(ctx, '', place),
      },
      () => assertRunning(ctx),
    );
    if (!left || left.match === 'same' || ctx.ledger?.isOfTurn) {
      return left;
    }
    const answered = await askAbout(ctx, request, left);
    if (answered) {
      return answered;
    }
  }
}

/**
 * The same call that a step elsewhere made, when this step can go on with it: it has its result, or is
 * safe to send again with the first key.
 *
 * @throws `NoeticErrorImpl` `connection_outcome_unknown` if it can be any other call that a step did
 *   elsewhere and that no step has. `turn_stuck` if that one had other arguments, in a turn: the host
 *   can decide there that it is another action.
 */
async function retriedCall(ctx: Context, request: CallRequest): Promise<RetriedCall | undefined> {
  if (!hasLastingEffect(request.info) || !(ctx instanceof ContextImpl)) {
    return undefined;
  }
  const left = await foundCall(ctx, request);
  if (!left || 'action' in left) {
    return left;
  }
  // What holds a path of an open graph is settled by an answer to it, but only a call that was cut off.
  const holdsPath = left.isKept && ctx.ledger?.isWithinPath(left.place);
  if (left.match === 'other' && ctx.ledger?.isOfTurn && !holdsPath) {
    ctx.ledger.refuseOther(left, {
      op: toolNameOf(request.connection.resolved.name, request.op),
    });
  }
  const key = left.key ?? idempotencyKeyFor(ctx, '', left.place);
  // One that was cut off has a record that says to which instance it went.
  const isKnown = left.hasEnded || !left.isKept;
  const canSend = request.info?.once === true && left.match === 'same' && isKnown && !left.isToCome;
  if (!left.result && !canSend) {
    throw unknownOutcome(request, key);
  }
  return {
    action: left,
    key,
  };
}

/** Whether a person can settle what this call comes in place of, if it does. */
function canBeSettled(ctx: Context, { connection, info }: CallRequest): boolean {
  const replaced = connection.pending?.replaced;
  const ledger = ctx instanceof ContextImpl ? ctx.ledger : undefined;
  return (
    replaced?.entry.kind === 'call' &&
    hasLastingEffect(info) &&
    ledger !== undefined &&
    !ledger.isWithinPath(replaced.place)
  );
}

/**
 * Asks about the call that was cut off and that this one comes in place of, in a run that is no turn.
 *
 * @throws `NoeticErrorImpl` `turn_stuck` in a turn, unless the host said to go on past that.
 */
async function settleReplaced(
  ctx: Context,
  request: CallRequest,
): Promise<RetriedCall | undefined> {
  const { connection, op } = request;
  const replaced = connection.pending?.replaced;
  if (!replaced || !(ctx instanceof ContextImpl) || !ctx.ledger) {
    return undefined;
  }
  const { entry, place } = replaced;
  if (ctx.ledger.actions.leftWithin(place).length === 0) {
    // Its step came back while this one waited.
    return undefined;
  }
  const left = {
    place,
    call: operationHash(entry),
  };
  if (await ctx.ledger.isGonePast(left)) {
    return undefined;
  }
  if (ctx.ledger.isOfTurn) {
    ctx.ledger.refuseOther(left, {
      op: toolNameOf(entry.connection, entry.op ?? op),
    });
  }
  return askAbout(ctx, request, {
    ...left,
    match: 'other',
    key: entry.key,
    hasEnded: false,
    isInOrder: false,
  });
}

/**
 * Looks at what earlier attempts left, before the call goes on or is sent: the same call of a step
 * elsewhere, if there is one to go on with.
 *
 * @throws What `assertResumable`, `retriedCall` and `settleReplaced` do.
 */
async function checkEarlier(
  ctx: Context,
  request: CallRequest,
  saved: PendingEntry | undefined,
): Promise<RetriedCall | undefined> {
  if (saved && ctx instanceof ContextImpl) {
    ctx.ledger?.actions.stand({
      place: placeOf(ctx),
      call: requestHash(request),
    });
  }
  assertResumable(request, saved, canBeSettled(ctx, request));
  if (saved) {
    return undefined;
  }
  return (await retriedCall(ctx, request)) ?? (await settleReplaced(ctx, request));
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

const placeOf = (ctx: Context): string => (ctx instanceof ContextImpl ? ctx.currentPath() : '');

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
      args: unknown;
    },
    /** The long operation this call waits for, once the provider has named it. */
    public taskId: string | undefined,
    private readonly retried: RetriedCall | undefined,
  ) {}

  /** What the ledger knows the call by. None when it can be made again. */
  private get action(): LeftAction | undefined {
    const { entry } = this.saved;
    return entry.effect
      ? {
          place: placeOf(this.ctx),
          call: operationHash(entry),
          key: entry.key,
          name: toolNameOf(entry.connection, entry.op ?? ''),
          shown: shownArgs(this.saved.args),
        }
      : undefined;
  }

  private get ledger(): StepLedger | undefined {
    return this.ctx instanceof ContextImpl ? this.ctx.ledger : undefined;
  }

  /** The call is over for good. */
  private async giveUp(): Promise<void> {
    if (this.action) {
      await this.ledger?.giveUp(this.action);
    }
    this.ledger?.actions.refuse(placeOf(this.ctx));
  }

  /**
   * Gives the call back to the step that made it. Resolves false if storage does not let it: the claim
   * can be on record then, and the entry of this step has to stay, as it alone has the key of the call.
   */
  private async unclaim(): Promise<boolean> {
    const { ledger, retried } = this;
    return retried !== undefined && ledger !== undefined
      ? ledger.unclaim(retried.action).then(
          () => true,
          () => false,
        )
      : false;
  }

  async sending(): Promise<void> {
    const { action } = this;
    if (action) {
      await this.ledger?.begin(action);
      this.ledger?.noteEffect(action.place, {
        call: action.call,
        key: action.key,
      });
    }
    // Before it is taken from the step that made it: a run that is cut off here leaves it on record.
    let isClaiming = false;
    try {
      await this.saved.pending?.write(this.saved.entry);
      if (this.retried) {
        isClaiming = true;
        const own = {
          place: placeOf(this.ctx),
          call: this.retried.action.call,
        };
        await this.ledger?.claim(this.retried.action, own, {
          isOwn: true,
        });
      }
    } catch (error) {
      if (!isClaiming || (await this.unclaim())) {
        await this.saved.pending?.takeBack().catch(() => undefined);
      }
      throw notBegun(
        {
          executionId: this.ledger?.executionId ?? this.ctx.id,
          path: placeOf(this.ctx),
          name: this.saved.entry.op ?? '',
        },
        error,
      );
    }
    if (this.saved.entry.effect) {
      assertRecording(this.ctx);
    }
    this.sent = true;
  }

  /** What it came to is on record for whichever step makes the call. */
  async done(output: unknown): Promise<void> {
    if (this.action?.call !== undefined) {
      await this.ledger?.keepDone(this.action, output);
    }
  }

  async refused(): Promise<void> {
    this.sent = false;
    await tidyUp(() => this.giveUp());
    await tidyUp(async () => this.saved.pending?.clear());
  }

  /** Without a record of its id, only this run can wait for the long operation: it does not park. */
  async taskStarted(taskId: string): Promise<void> {
    this.taskId = taskId;
    await tidyUp(async () => {
      await this.saved.pending?.write({
        ...this.saved.entry,
        taskId,
      });
      this.markWaiting();
    });
  }

  /** The long operation is over without a result, which waiting for it once more cannot change. */
  async taskFailed(): Promise<void> {
    await tidyUp(async () =>
      this.saved.pending?.write({
        ...this.saved.entry,
        taskId: this.taskId,
        failed: true,
      }),
    );
    await tidyUp(() => this.giveUp());
  }

  /** The call failed and left nothing behind, so the next attempt owes this one nothing. */
  async failed(): Promise<void> {
    if (!this.saved.entry.effect) {
      await this.saved.pending?.clear().catch(() => undefined);
    }
  }

  /** The provider explicitly reported `outcome_unknown`: never auto-retry on resume. */
  async markOutcomeUnknown(): Promise<void> {
    await tidyUp(async () =>
      this.saved.pending?.write({
        ...this.saved.entry,
        ...(this.taskId !== undefined && {
          taskId: this.taskId,
        }),
        effect: true,
        outcomeUnknown: true,
      }),
    );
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
  more: Pick<UnknownOutcome, 'retry' | 'howToSettle'> = {},
): NoeticErrorImpl {
  return new NoeticErrorImpl({
    kind: 'connection_outcome_unknown',
    connection: connection.resolved.name,
    op,
    key,
    ...more,
  });
}

/**
 * Checks what an earlier attempt left on record of this call. What it comes in place of is for
 * `settleReplaced` if a person can settle that.
 *
 * @throws `NoeticErrorImpl` `connection_outcome_unknown` when it may have acted and cannot be picked up.
 */
function assertResumable(
  request: CallRequest,
  saved: PendingEntry | undefined,
  isToSettle: boolean,
): void {
  const { connection, info } = request;
  const { unreadable, replaced } = connection.pending ?? {};
  if (unreadable || (replaced && !isToSettle)) {
    // It asks about what was cut off: that is what a person can say more of.
    throw unknownOutcome(request, replaced?.entry.key ?? connection.idempotencyKey);
  }
  if (!saved || isOverWithTask(saved)) {
    return;
  }
  if (saved.outcomeUnknown) {
    throw unknownOutcome(request, saved.key);
  }
  const mayHaveActed = hasLastingEffect(info) || saved.effect;
  if (mayHaveActed && !canResume(request, saved)) {
    throw unknownOutcome(request, saved.key);
  }
}

function canResume({ connection, op, argsHash, info }: CallRequest, saved: PendingEntry): boolean {
  if (saved.outcomeUnknown) {
    return false;
  }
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

/** Whether the long operation of `saved` is known to have failed: nothing waits for it, in no run. */
function isOverWithTask({ taskId, failed }: PendingEntry): boolean {
  return taskId !== undefined && failed === true;
}

/**
 * What the call goes on from, and its key. If it was refused, or its long operation failed, and its
 * code starts it once more, it is a new call: a server gives the same outcome to the same key.
 */
function goesOnFrom(
  ctx: Context,
  request: CallRequest,
  {
    saved,
    retried,
  }: {
    saved: PendingEntry | undefined;
    retried: RetriedCall | undefined;
  },
): {
  prior: PendingEntry | undefined;
  key: string;
} {
  const {
    connection: { idempotencyKey },
    argsHash,
  } = request;
  const ledger = ctx instanceof ContextImpl ? ctx.ledger : undefined;
  if (!ledger) {
    // Its place has a number alone, which the step after a failed one gets again.
    return {
      prior: saved,
      key: saved?.key ?? `${idempotencyKey}:${argsHash}`,
    };
  }
  const place = placeOf(ctx);
  const times = ledger.actions.timesAnew(place);
  const isOver = saved !== undefined && isOverWithTask(saved);
  const last = ledger.actions.numberOf(place, requestHash(request));
  const number = Math.max(times, isOver ? last + 1 : last);
  const prior = isOver ? undefined : saved;
  return {
    prior,
    key:
      prior?.key ?? retried?.key ?? (number > 0 ? `${idempotencyKey}~${number}` : idempotencyKey),
  };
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
  if (code === 'outcome_unknown' || (hasTask && code === 'not_found')) {
    return unknownOutcome(request, key);
  }
  if (aborted || turnEndingIn(error)) {
    return error;
  }
  if (hasTask) {
    return !failure || code === 'unavailable'
      ? unknownOutcome(request, key, {
          retry: connection.pending ? 'task' : undefined,
        })
      : error;
  }
  if (!progress.sent || !hasLastingEffect(info)) {
    return error;
  }
  const canRetry =
    connection.pending !== undefined && info?.once === true && argsHash !== undefined;
  return unknownOutcome(request, key, {
    retry: canRetry ? 'same-key' : undefined,
  });
}

/** Records what the call gave, unless it is sensitive. */
async function keepOutput(
  cassette: StepCassette,
  { connection, info }: CallRequest,
  output: unknown,
): Promise<void> {
  const { sensitive } = await persistOutputBlobs(cassette, output);
  if (sensitive) {
    return;
  }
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

/**
 * Whether the long operation is over: it failed, or was cancelled for a question nobody answered. To
 * cancel one that runs is only to ask for it: it can go through all the same.
 */
function isTaskOver(error: unknown, signal: AbortSignal): boolean {
  const kind = isNoeticError(error) && !signal.aborted ? error.noeticError.kind : undefined;
  return kind === 'connection_failed' || kind === 'connection_input_required';
}

async function handleCallError(params: {
  error: unknown;
  key: string;
  request: CallRequest;
  progress: CallProgress;
  signal: AbortSignal;
}): Promise<never> {
  const { error, key, request, progress, signal } = params;
  const isProviderUnknown =
    isNoeticError(error) &&
    error.noeticError.kind === 'connection_failed' &&
    error.noeticError.error.code === 'outcome_unknown';
  const failure = callFailure({
    error,
    key,
    request,
    progress,
    aborted: signal.aborted,
  });
  if (isProviderUnknown) {
    await progress.markOutcomeUnknown().catch(() => undefined);
  }
  if (progress.taskId !== undefined && isTaskOver(failure, signal)) {
    // Only what a retry may do depends on it, so the call's own error comes first.
    await progress.taskFailed().catch(() => undefined);
  }
  if (failure === error && !signal.aborted && progress.taskId === undefined) {
    await progress.failed();
  }
  throw failure;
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

  const own =
    baseCtx instanceof ContextImpl
      ? baseCtx.ledger?.ownResultOf({
          place: placeOf(baseCtx),
          call: operationHash({
            connection: target.name,
            op: step.op,
            argsHash: hashStepInput(args),
          }),
        })
      : undefined;
  if (own) {
    return frameworkCast<O>(own.output);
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
  const signal = signalOf(baseCtx);
  const request: CallRequest = {
    connection,
    op: step.op,
    args,
    argsHash: hashStepInput(args),
    info,
  };
  noteLastingEffect(baseCtx, request);
  let retried: RetriedCall | undefined;
  const found = await reconcilePending(connection, signal, {
    ctx: baseCtx,
    check: async (saved) => {
      retried = await checkEarlier(baseCtx, request, saved);
    },
  });
  if (retried?.action.result) {
    return frameworkCast<O>(retried.action.result.output);
  }
  const { prior, key } = goesOnFrom(baseCtx, request, {
    saved: found,
    retried,
  });
  const progress = new CallProgress(
    baseCtx,
    {
      pending: connection.pending,
      entry: pendingCall(request, {
        stepId: step.id,
        key,
        prior,
      }),
      args,
    },
    prior?.taskId,
    retried,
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
    await handleCallError({
      error,
      key,
      request,
      progress,
      signal,
    });
  } finally {
    progress.stopWaiting();
  }
  await progress.done(output);
  if (cassette) {
    await keepOutput(cassette, request, output);
  }
  return frameworkCast<O>(output);
}

//#endregion
