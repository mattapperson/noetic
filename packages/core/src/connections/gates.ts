/**
 * The gates (spec 35 § Gates). Every connection call — from the model, a
 * step, or a document — passes the same gates, in order:
 *
 * 1. The operation exists on the connection, and for steps and documents is
 *    declared by the manifest or handle. A model or a document may not call
 *    one the server keeps for its own page (`ui.visibility`).
 * 2. Its arguments match the operation's schema. Nothing is defaulted.
 * 3. Its refs were issued by this harness to this thread, for this connection.
 * 4. The connection's `policy`; `guarded` operations need approval unless the
 *    policy allows them.
 * 5. `beforeToolCall` layers and the harness approver, as for any tool.
 * 6. Secrets are filled in, and the call is sent.
 *
 * A refusal throws `steering_denied` (a step fails with it; a model tool
 * returns it as a tool error). A server that refuses with `guarded` is asked
 * for approval and retried with `_meta["tools.noetic/confirmed"]`. Long
 * operations are waited on, with progress reported as `connection_task`.
 */

import type {
  ArtifactStore,
  CallOutcome,
  Connection,
  ConnectionOperationInfo,
  ConnectionPolicy,
  ConnectionTaskStatus,
  Context,
  SecretResolver,
  SteeringDecision,
} from '@noetic-tools/types';
import { SteeringAction } from '@noetic-tools/types';
import { willRunAgain } from '../runtime/durable/parking';
import type { EarlierApproval, PlaceOfAsk, ToolCallHold } from '../runtime/tool-call-result';
import { isForModel } from '../util/model-visibility';
import { toolNameOf } from '../util/tool-name';
import { attachBlobs, checkBlobs } from './blobs';
import { deniedError, failedError, inputRequiredError } from './errors';
import { validateJsonSchema } from './json-schema';
import { evaluatePolicy } from './policy';
import type { RefScope, RefSealer } from './refs';
import type { ConnectionCaller, GatedCallOptions } from './registry-types';
import type { SecretScrubber } from './secrets';
import { checkSecrets, fillSecrets } from './secrets';
import { ownValue } from './values';

//#region Types

/** A call as the harness's own gates (layers, approver) see it. */
export interface GateRequest {
  readonly connection: string;
  readonly op: string;
  /** The arguments with secrets still unfilled. */
  readonly args: unknown;
  readonly caller: ConnectionCaller;
  /** The name a tool pipeline would know the call by: `<connection>_<op>`. */
  readonly toolName: string;
  readonly callId?: string;
  /** For a model's call: how its tool pipeline holds it. */
  readonly hold?: ToolCallHold;
  /** For a call that the code of a tool or a step makes: its place, where it is asked about. */
  readonly place?: PlaceOfAsk;
  /** The layers were asked about this very call. */
  readonly isSteered?: boolean;
  /** It is code's, and declared to have a lasting effect: see `GateHooks.repeated`. */
  readonly isLasting?: boolean;
  readonly ctx?: Context;
  /** Why approval is being asked: a policy or profile flag, or a server's `guarded` refusal. */
  readonly reason?: 'policy' | 'guarded';
}

/** The harness hooks gate 5 runs, and who answers long operations' questions. */
export interface GateHooks {
  /** `beforeToolCall` layers. Skipped for a call whose tool pipeline or step already ran them. */
  beforeCall?(request: GateRequest): Promise<SteeringDecision>;
  /** Refuses a call that may be one which its code sent before with other arguments. */
  repeated?(request: GateRequest): Promise<void>;
  /** Notes that a call is about to be sent under `key`. What it resolves is told what came of it. */
  sending?(
    request: GateRequest,
    key: string,
  ): Promise<((cameOf: 'done' | 'refused') => Promise<void>) | undefined>;
  /** The harness approver. Without one, calls that need approval are refused. */
  approve?(request: GateRequest): Promise<SteeringDecision>;
  /**
   * What an earlier run of this call was told. An answer still applies when the policy
   * stopped asking for approval, and a no when it asks (`needsApproval`).
   */
  earlier?(request: GateRequest, needsApproval: boolean): Promise<EarlierApproval | undefined>;
  /** Answers an `input_required` question; `undefined` when nobody can. */
  answerInput?(
    request: GateRequest & {
      readonly status: ConnectionTaskStatus;
    },
  ): Promise<
    | {
        readonly answer: unknown;
      }
    | undefined
  >;
}

/** Everything one gated call runs against. */
export interface GateContext {
  readonly name: string;
  readonly connection: Connection;
  readonly policy?: ConnectionPolicy;
  readonly executionId: string;
  readonly refScope: RefScope;
  readonly refs: RefSealer;
  readonly scrubber: SecretScrubber;
  readonly secrets?: SecretResolver;
  readonly artifacts: ArtifactStore;
  readonly hooks: GateHooks;
  /** Progress of a long operation (the registry emits `connection_task`). */
  readonly onTask?: (op: string, status: ConnectionTaskStatus, stepId?: string) => void;
  /** An operation with effects ran (connection views re-read `'effect'` reads). */
  readonly onEffect?: () => void;
}

//#endregion

//#region Helpers

function refuse(decision: SteeringDecision, fallback: string): never {
  throw deniedError(decision.guidance ?? fallback);
}

function operationInfo(
  gc: GateContext,
  op: string,
  opts: GatedCallOptions,
): ConnectionOperationInfo {
  const info = ownValue(gc.connection.manifest.operations, op);
  if (!info) {
    throw deniedError(`operation '${op}' is not offered by connection '${gc.name}'`);
  }
  if (opts.declaredOps && !opts.declaredOps.includes(op)) {
    throw deniedError(
      `operation '${op}' on connection '${gc.name}' is not declared by the handle or manifest`,
    );
  }
  if (opts.caller !== 'step' && !isForModel(info)) {
    throw deniedError(
      `operation '${op}' on connection '${gc.name}' is for the server's own page, not a model or a document`,
    );
  }
  return info;
}

function checkArguments(info: ConnectionOperationInfo, args: unknown, connection: string): void {
  const errors = validateJsonSchema(info.inputSchema, args);
  if (errors.length === 0) {
    return;
  }
  throw deniedError(
    `arguments for '${info.name}' on connection '${connection}' do not match its schema: ${errors.join('; ')}`,
  );
}

async function approve(gc: GateContext, request: GateRequest): Promise<void> {
  const approver = gc.hooks.approve;
  if (!approver) {
    throw deniedError(
      `operation '${request.op}' on connection '${gc.name}' needs approval, but the harness has no approver`,
    );
  }
  const decision = await approver(request);
  if (decision.action !== SteeringAction.Allow) {
    refuse(decision, `operation '${request.op}' on connection '${gc.name}' was not approved`);
  }
}

/**
 * @internal Whether the operation is declared to have a lasting effect, so it is not repeated
 * unasked: `once: true`, `effects: true`, or an MCP server's `annotations.destructiveHint: true`
 * (spec 35 § Gates). Whoever declares nothing is not protected.
 */
export function isDeclaredLasting(info: ConnectionOperationInfo | undefined): boolean {
  return (
    info?.once === true || info?.effects === true || info?.annotations?.destructiveHint === true
  );
}

/** Resolves true when the call was approved, false when it needed no approval. */
async function runHarnessGates(
  gc: GateContext,
  request: GateRequest,
  needsApproval: boolean,
): Promise<boolean> {
  if (!request.isSteered && gc.hooks.beforeCall) {
    const decision = await gc.hooks.beforeCall(request);
    if (decision.action !== SteeringAction.Allow) {
      refuse(decision, `operation '${request.op}' was refused by a steering layer`);
    }
  }
  const earlier = await gc.hooks.earlier?.(request, needsApproval);
  if (!needsApproval && !earlier) {
    return false;
  }
  if (earlier?.kind === 'refused') {
    refuse(earlier.approval.decision, `operation '${request.op}' was not approved`);
  }
  await approve(gc, request);
  return true;
}

/**
 * @internal
 * Whether an aborted `ctx` leaves the long operation it waited for running: a parked turn
 * comes back for its task (spec 23 § Parked turns), and so does one that was cut off.
 */
export function leavesTaskRunning(ctx: Context | undefined): boolean {
  return willRunAgain(ctx?.abortReason);
}

/** Waits for a long operation, answering questions through the hooks when someone can. */
async function awaitTask(
  gc: GateContext,
  request: GateRequest & {
    readonly taskId: string;
    readonly signal: AbortSignal;
    readonly stepId?: string;
    readonly onTask?: (status: ConnectionTaskStatus) => void;
  },
): Promise<CallOutcome> {
  const controller = new AbortController();
  const onParentAbort = (): void => controller.abort(request.signal.reason);
  request.signal.addEventListener('abort', onParentAbort, {
    once: true,
  });
  if (request.signal.aborted) {
    onParentAbort();
  }
  let unanswered: ConnectionTaskStatus | undefined;
  let unasked: unknown;
  const answering = new Set<string>();
  const answer = async (status: ConnectionTaskStatus): Promise<void> => {
    const question = status.request;
    if (!question || answering.has(question.id)) {
      return;
    }
    answering.add(question.id);
    const reply = await gc.hooks
      .answerInput?.({
        ...request,
        status,
      })
      .catch((error: unknown) => {
        unasked = error;
        controller.abort();
        throw error;
      });
    if (!reply) {
      unanswered = status;
      controller.abort();
      return;
    }
    await gc.connection.tasks.respond(request.taskId, question.id, reply.answer);
  };
  try {
    return await gc.connection.tasks.result(request.taskId, {
      signal: controller.signal,
      onProgress: (status) => {
        // The registry emits `connection_task` (to the caller's run when it has a ctx).
        gc.onTask?.(request.op, status, request.stepId);
        request.onTask?.(status);
        if (status.state === 'input_required') {
          // A turn that parks while the question is open aborts the wait for its
          // answer; the task itself is what reports that, below.
          void answer(status).catch(() => undefined);
        }
      },
    });
  } catch (e) {
    if (unanswered?.request) {
      await gc.connection.tasks.cancel(request.taskId).catch(() => undefined);
      throw inputRequiredError(gc.name, unanswered.request);
    }
    if (unasked !== undefined && !request.signal.aborted) {
      // Nobody knows of the question, so no answer comes. The operation goes on, and is asked about again.
      throw unasked;
    }
    if (request.signal.aborted && !leavesTaskRunning(request.ctx)) {
      await gc.connection.tasks.cancel(request.taskId).catch(() => undefined);
    }
    throw e;
  } finally {
    request.signal.removeEventListener('abort', onParentAbort);
  }
}

/** Sends the call, retrying once with `confirmed` after a server's `guarded` refusal is approved. */
async function send(
  gc: GateContext,
  request: GateRequest & {
    readonly filled: unknown;
    readonly opts: GatedCallOptions;
    readonly confirmed: boolean;
    /** The policy's `allow` names the operation: a `guarded` refusal is confirmed without asking. */
    readonly policyAllows: boolean;
  },
): Promise<CallOutcome> {
  await request.opts.beforeSend?.();
  const noteEnd = request.isLasting
    ? await gc.hooks.sending?.(request, request.opts.idempotencyKey)
    : undefined;
  request.opts.signal.throwIfAborted();
  const result = await gc.connection.call(request.op, request.filled, {
    signal: request.opts.signal,
    idempotencyKey: request.opts.idempotencyKey,
    ...(request.confirmed
      ? {
          confirmed: true,
        }
      : {}),
    ...(request.opts.toolCallId === undefined
      ? {}
      : {
          toolCallId: request.opts.toolCallId,
        }),
  });
  if (
    result.status === 'error' &&
    result.error.code !== 'unavailable' &&
    result.error.code !== 'outcome_unknown'
  ) {
    await request.opts.onRefused?.();
    await noteEnd?.('refused');
  }
  if (result.status === 'error' && result.error.code === 'guarded' && !request.confirmed) {
    if (!request.policyAllows) {
      await approve(gc, {
        ...request,
        reason: 'guarded',
      });
    }
    return send(gc, {
      ...request,
      confirmed: true,
    });
  }
  if (result.status === 'task') {
    await request.opts.onTaskStarted?.(result.taskId);
  }
  const outcome =
    result.status === 'task'
      ? await awaitTask(gc, {
          ...request,
          taskId: result.taskId,
          signal: request.opts.signal,
          stepId: request.opts.stepId,
          onTask: request.opts.onTask,
        })
      : result;
  if (outcome.status === 'ok') {
    await noteEnd?.('done');
  }
  return outcome;
}

/** Scrubs secrets, seals refs and links blobs in a value coming in from a connection. */
export async function admitIncoming(
  gc: Pick<GateContext, 'scrubber' | 'refs' | 'refScope' | 'artifacts' | 'executionId' | 'name'>,
  value: unknown,
  stepPath?: string,
): Promise<unknown> {
  const scrubbed = gc.scrubber.scrub(value);
  const sealed = await gc.refs.sealAll(scrubbed, gc.refScope);
  await attachBlobs(sealed, gc.artifacts, {
    executionId: gc.executionId,
    source: gc.name,
    stepPath,
  });
  return sealed;
}

/** Turns a call's outcome into its output: errors throw, effects are counted, the rest is admitted. */
async function outputOf(
  gc: GateContext,
  result: {
    readonly op: string;
    readonly info: ConnectionOperationInfo | undefined;
    readonly outcome: CallOutcome;
    readonly stepId: string | undefined;
  },
): Promise<unknown> {
  const { op, info, outcome, stepId } = result;
  if (outcome.status === 'error') {
    throw failedError(gc.name, op, gc.scrubber.scrub(outcome.error));
  }
  if (isDeclaredLasting(info)) {
    gc.onEffect?.();
  }
  return admitIncoming(gc, outcome.output, stepId);
}

//#endregion

//#region Public API

/**
 * Waits on a long operation a previous attempt started, instead of sending the
 * operation again (spec 35 § Durability: "waiting on the same task"). Its
 * outcome is handled exactly as `gatedCall`'s.
 *
 * @throws NoeticErrorImpl `connection_failed` or `connection_input_required`.
 */
export async function gatedAwaitTask(
  gc: GateContext,
  task: {
    readonly op: string;
    readonly taskId: string;
    readonly opts: GatedCallOptions;
  },
): Promise<unknown> {
  const { op, taskId, opts } = task;
  const outcome = await awaitTask(gc, {
    connection: gc.name,
    op,
    args: {},
    caller: opts.caller,
    toolName: toolNameOf(gc.name, op),
    callId: opts.toolCallId ?? opts.stepId,
    ctx: opts.ctx,
    taskId,
    signal: opts.signal,
    stepId: opts.stepId,
    onTask: opts.onTask,
  });
  return outputOf(gc, {
    op,
    info: ownValue(gc.connection.manifest.operations, op),
    outcome,
    stepId: opts.stepId,
  });
}

/**
 * Runs one call through gates 1–6 and returns its output.
 *
 * @throws NoeticErrorImpl `steering_denied` when a gate refuses,
 * `connection_ref_invalid`, `connection_secret_refused`, `connection_failed`
 * or `connection_input_required`.
 */
export async function gatedCall(
  gc: GateContext,
  call: {
    readonly op: string;
    readonly args: unknown;
    readonly opts: GatedCallOptions & {
      readonly ctx?: Context;
    };
  },
): Promise<unknown> {
  const { op, args, opts } = call;
  const info = operationInfo(gc, op, opts);
  // Secrets first: one in a field that is not `sensitive` is refused as such
  // (`connection_secret_refused`), not as a schema mismatch.
  checkSecrets(args, {
    connection: gc.name,
    op,
    caller: opts.caller,
    inputSchema: info.inputSchema,
    ...(opts.caller === 'document'
      ? {
          allowedSecrets: opts.documentSecrets ?? [],
        }
      : {}),
  });
  checkArguments(info, args, gc.name);
  await checkBlobs(args, gc.artifacts, gc.name);
  await gc.refs.checkAll(args, gc.refScope);
  const verdict = evaluatePolicy(gc.policy, op, info.guarded === true);
  if (verdict.kind === 'deny') {
    throw deniedError(verdict.reason);
  }
  const request: GateRequest = {
    connection: gc.name,
    op,
    args,
    caller: opts.caller,
    toolName: toolNameOf(gc.name, op),
    callId: opts.toolCallId ?? opts.stepId,
    hold: opts.hold,
    place: opts.place,
    isSteered: opts.isSteered,
    ctx: opts.ctx,
    reason: verdict.needsApproval ? 'policy' : undefined,
    isLasting: opts.place !== undefined && isDeclaredLasting(info),
  };
  if (request.isLasting) {
    await gc.hooks.repeated?.(request);
  }
  const confirmed = await runHarnessGates(
    gc,
    request,
    verdict.needsApproval || opts.mustAsk === true,
  );
  const filled = await fillSecrets(args, {
    resolver: gc.secrets,
    scrubber: gc.scrubber,
    signal: opts.signal,
  });
  const outcome = await send(gc, {
    ...request,
    filled,
    opts,
    confirmed,
    policyAllows: verdict.explicitlyAllowed,
  });
  return outputOf(gc, {
    op,
    info,
    outcome,
    stepId: opts.stepId,
  });
}

//#endregion
