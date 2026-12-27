import type { LLMResponse } from './common';
import type { Context } from './context';
import type { ContextLayer } from './context-layer';
import type { DecideRequest, DecideResponse, DecisionRecord } from './decide';
import type { HeldCall, ParallelPath } from './held-call';
import type { DecisionItem, ExecuteInput, Item } from './items';
import type { PathsItem } from './paths-item';
import type { OnSteerParams, SteerVerdict } from './steering';
import type { SteeringDecision } from './steering-decision';

/** @public What `AgentHarness.execute()` takes: a message, a decision, a change to a graph's paths, or several of them. */
export type ExecuteArgument =
  | ExecuteInput
  | DecisionItem
  | PathsItem
  | ReadonlyArray<Item | DecisionItem | PathsItem>;

/**
 * @public The judgment calls an agent harness makes for a step: the steering
 * hooks around tool and model calls, and typed decisions. Part of
 * `AgentHarnessContract`.
 */
export interface HarnessJudgmentContract {
  /** Answer typed questions with a decision model, or estimate with a chat model. See spec 32. */
  decide(request: DecideRequest): Promise<DecideResponse>;
  /** Run every layer's `onDecision` hook, in slot order. */
  notifyDecision(layers: ContextLayer[], record: DecisionRecord, ctx: Context): Promise<void>;
  beforeToolCall(
    layers: ContextLayer[],
    toolName: string,
    toolArgs: unknown,
    ctx: Context,
    callId?: string,
  ): Promise<SteeringDecision>;
  afterModelCall(
    layers: ContextLayer[],
    response: LLMResponse,
    ctx: Context,
  ): Promise<SteeringDecision>;
  /**
   * Ask whether an action that needs a person's go-ahead may run, by the harness's
   * one approval rule (spec 08 § Held tool calls): its `approveToolCall` approver
   * decides, and with none, or when the approver answers `hold`, the action is
   * held until a decision passed to `harness.execute()` answers it. Resolves the settled decision, so it
   * waits for as long as the action is held.
   *
   * Optional: a harness without it has no approval seam, and callers fall back to
   * their own rule.
   */
  approve?(request: ApproveRequest): Promise<SteeringDecision>;
  /**
   * Run a steer through every layer's `onSteer` hook, in slot order. A harness
   * without it lands each steer at its delivery mode's default point, unchanged.
   */
  onSteer?(
    layers: ContextLayer[],
    params: Pick<OnSteerParams, 'steer' | 'point' | 'action' | 'pendingCalls'>,
    ctx: Context,
  ): Promise<SteerVerdict>;
}

/** @public What `harness.approve()` is asked about. */
export interface ApproveRequest {
  /** The name the action is shown under and held as. */
  toolName: string;
  /** What it will be done with: exactly what a person is asked to approve. */
  toolArgs: unknown;
  /** Identifies the action. The same id, asked again after a resume, finds its answer. */
  callId: string;
  ctx: Context;
  /**
   * Whether the turn may park while the action is held. Default `true`. Pass
   * `false` when something outside the run is waiting on the answer and would not
   * survive the turn stopping, such as a live agent session.
   */
  park?: boolean;
}

/**
 * @public Parameters passed to the harness approver for a call to a tool that
 * declares `needsApproval`.
 */
export interface ApproveToolCallParams {
  toolName: string;
  /** The validated arguments — exactly what `execute` receives if the call is approved. */
  toolArgs: unknown;
  /** Correlation id of the pending call; see `BeforeToolCallParams.callId`. */
  callId?: string;
  /**
   * The `questionId` of the call when the approver answers `hold`. One that asks a person itself
   * passes it on, for the decision to name.
   */
  questionId?: string;
  /**
   * The calling step's context. An approver that waits on a human passes it
   * to `ctx.harness.send` / `ctx.harness.recv` to park on a channel.
   */
  ctx: Context;
}

/**
 * @public Decides whether a call to a tool that declares `needsApproval` may
 * run. Configured once per harness (`AgentHarness({ approveToolCall })`) and
 * consulted after every `beforeToolCall` layer has allowed the call. `allow`
 * runs the call; any other action refuses it, with `guidance` as the reason.
 * May be async and may wait — e.g. on a channel a human answers.
 */
export type ToolApprover = (
  params: ApproveToolCallParams,
) => SteeringDecision | Promise<SteeringDecision>;

//#region Held calls

/**
 * @public The answer to a held call: a decision for one that waits for approval, an
 * output for one that waits for its result. A call held as `outcome` takes either:
 * an output says it landed and gives its result, `allow` runs it again, and
 * `deny` or `guide` refuses it. A path held as `path` takes an output, which completes
 * it, `allow`, which runs it again, or `deny`, which leaves it failed. The same decisions
 * reach a path that has not started: `deny` withdraws it and an output completes it.
 */
export type HeldResolution =
  | {
      readonly action: 'allow' | 'deny' | 'guide';
      readonly guidance?: string;
    }
  | {
      readonly output: unknown;
    };

/**
 * @public How a held call stopped being held (spec 08 § Held tool calls). Carried by the
 * `tool_call_settled` event, and as `signal.reason` of the `onHeld` handler's signal.
 *
 * - `answer`: a decision settled it, from `execute()`, from the `onHeld` handler
 *   itself, or from another harness over the same storage. A call another harness
 *   settled and finished its turn on is reported as answered, however it ended.
 * - `due`: its deadline passed with `onDue: 'deny'`.
 * - `skipped`: a steer applied at the `held` steer point skipped it.
 * - `cancelled`: its turn was aborted, interrupted or abandoned, the agent that asked
 *   stopped waiting, or the harness closed.
 */
export interface HeldCallSettled {
  readonly callId: string;
  readonly name: string;
  readonly argsHash: string;
  readonly reason: HeldCall['reason'];
  readonly by: 'answer' | 'due' | 'skipped' | 'cancelled';
}

/** @public What the `onHeld` handler is given beside the call. */
export interface HeldCallContext {
  /**
   * Aborts once the call is settled any way at all; `signal.reason` is the
   * `HeldCallSettled`. A host closes the question it showed when it aborts. A call
   * settled by another harness over shared storage is seen within two seconds.
   */
  readonly signal: AbortSignal;
  /** The execution the call is held under. */
  readonly executionId: string;
  /** The thread, when the call is held by a thread's turn. */
  readonly threadId?: string;
}

/**
 * @public Puts a held call in front of a person (`AgentHarnessOpts.onHeld`). Called once
 * per question per process. Return the person's answer, taken as a decision item passed
 * to `execute()` is, or `undefined` to leave the call held for an answer that comes
 * another way. An answer returned after `signal` aborted is dropped.
 */
export type HeldCallHandler = (
  call: HeldCall,
  held: HeldCallContext,
) => HeldResolution | undefined | Promise<HeldResolution | undefined>;

/**
 * @public Why a held call could not be answered (`AgentHarnessOpts.onHeldFailed`): the
 * call stays held, with no deadline of its own, until `retry()` or another answer
 * settles it.
 *
 * - `handler`: the `onHeld` handler threw. Core does not ask it again by itself.
 * - `answer`: the answer it returned was not recorded, after a few tries. A
 *   `hold_refused` error may mean the answer itself was refused, which the same answer
 *   will be again.
 */
export interface HeldCallFailure {
  readonly stage: 'handler' | 'answer';
  readonly error: unknown;
  /**
   * Try the failed stage again: ask the handler again, or record the same answer
   * again. A failure is reported to `onHeldFailed` again; success settles the call.
   */
  retry(): void;
}

/**
 * @public Told when a held call could not be answered (`AgentHarnessOpts.onHeldFailed`),
 * so the host can say so and offer to retry. `held.signal` aborts once the call
 * settles any way.
 */
export type HeldFailureHandler = (
  call: HeldCall,
  failure: HeldCallFailure,
  held: HeldCallContext,
) => void;

/**
 * @public What a steer does at the `held` steer point before any layer has a say:
 * `apply` skips the held calls for it, `defer` keeps it queued behind them.
 */
export type HeldSteerPolicy = 'apply' | 'defer';

/** @public What a tool returns to leave its result open: see `hold()`. */
export interface ToolHold {
  readonly kind: 'noetic/tool-hold';
  /** Passed to whoever answers, as `HeldCall.request`. */
  readonly request?: unknown;
  readonly dueAt?: number;
  readonly onDue?: 'deny' | 'keep';
}

//#endregion

//#region Trail

/**
 * @public One step a run finished, as its trail keeps it (spec 23 § The trail):
 * who ran it, under which flow version, and the receipt of what it did. A mark
 * outlives the ledger entry it came from.
 */
export interface TrailMark {
  readonly executionId: string;
  /** The step's ledger path. */
  readonly path: string;
  readonly stepId: string;
  readonly kind: string;
  /** ISO time the step finished. */
  readonly completedAt: string;
  /** The flow version the step ran under, when the harness names one. */
  readonly version?: string;
  /** The lease term of the harness that ran it, on storage with `swap`. */
  readonly term?: number;
  /** That harness's name in the lease. */
  readonly holder?: string;
  /** The receipt of a step with a lasting effect, when its output carried one. */
  readonly receipt?: unknown;
}

/**
 * @public A tool call an execution's step ledger holds, so a resume of that execution
 * goes on from it rather than having the model ask for it again (spec 23a § Tool calls
 * in a round). The model's request is on record; `settled` says whether its result is too.
 */
export interface RecordedToolCall {
  /** The call id the model gave the call. */
  readonly callId: string;
  /** The tool the model called. */
  readonly name: string;
  /** The ledger path of the entry that holds the request: a step, or one of its rounds. */
  readonly path: string;
  /**
   * The call's result is on record too: a resume replays it, the result item
   * included, and the tool does not run. False when only the request is (a round cut
   * off while the call ran): a resume does not replay a result for it. The call runs
   * again with the idempotency key it had, unless its tool is `durable: true` (the
   * call is held for a person) or it needs approval (it waits for one).
   */
  readonly settled: boolean;
}

/**
 * @public
 * A thread's turn as storage holds it, when a wake is about to run it again
 * (spec 23 § Parked turns): what `AgentHarnessOpts.turnOptions` is asked about.
 */
export interface StoredTurn {
  readonly threadId: string;
  readonly executionId: string;
  /** The ids of the messages the turn delivers, in order. */
  readonly messageIds: ReadonlyArray<string>;
  /**
   * The id of the message that started the turn, whose options it began with. Not always the
   * first of `messageIds`: messages kept from before go ahead of it, and can be another person's.
   */
  readonly startedBy: string;
  /** The `resourceId` the turn runs for, when it has one. */
  readonly resourceId?: string;
  /** The flow version the turn last ran under, when the harness names one. */
  readonly version?: string;
  /** Set while the turn is parked. */
  readonly parked?: {
    readonly until?: number;
  };
  /**
   * A decision about the turn is on record that no run has acted on yet: an answer to a held call
   * of a parked turn, or `continue` or `restart` for a stuck one. `wake()` has the turn act on it. Never set while the
   * turn is stuck: an answer to one of its calls counts once the host has settled it.
   */
  readonly decided?: true;
  /**
   * Set when the turn ended without an answer and is still on record: it failed, or was
   * aborted. It stays until its messages are delivered again, or different ones replace it. A
   * wake that names a failed turn runs it again; an aborted one runs only when its message is
   * sent again.
   */
  readonly stopped?: true;
  /** Set while the turn is cut (spec 23 § Cut turns). */
  readonly cut?: {
    readonly reason: string;
    readonly count: number;
    readonly at: number;
  };
}

/**
 * @public
 * What a thread's stored record holds (spec 23a § Sessions): what
 * `AgentHarness.getStoredThread` resolves, so a host decides whether to seed
 * history without reading storage keys.
 */
export interface StoredThread {
  readonly threadId: string;
  /** The record holds history, from a finished turn or `seedSessionHistory`. */
  readonly hasHistory: boolean;
  /** The turn in flight, cut off or parked, as `turnOptions` sees it. */
  readonly turn?: StoredTurn;
  /**
   * The paths of the turn's open `inParallel` steps with `onFailure: 'hold'`, in the
   * order they were listed (spec 03 § Open Graphs). Absent when none is open.
   */
  readonly paths?: ReadonlyArray<ParallelPath>;
  /**
   * How each message the record knows stands, once per message: the last 100 that got no
   * answer, those of the last 20 finished turns, and those that wait. A message of `turn` is
   * here only when it was dropped. Absent when there are none.
   *
   * The `text` of a message is what was said to its sender. Do not forward this list to a
   * client as it is.
   */
  readonly messages?: ReadonlyArray<StoredMessage>;
}

/**
 * @public How a message sent to a thread stands (`StoredThread.messages`):
 *
 * - `waiting`: kept until the turn in flight ends.
 * - `answered`: its turn finished, or the turn that took it as a steer, and said `text`.
 * - `dropped`: it gets no answer. That turn was interrupted, aborted or abandoned, or
 *   `keptSteers` dropped it. Send it again with the same `messageId` and it runs.
 * - `retry`: that turn failed or was cut, and another has replaced it. It runs once it is
 *   delivered again. So does one that was sent again while its turn was being given up.
 */
export type StoredMessage =
  | {
      readonly id: string;
      readonly status: 'waiting' | 'dropped' | 'retry';
    }
  | {
      readonly id: string;
      readonly status: 'answered';
      readonly text: string;
    };

/** @public A call with a lasting effect that the code of a stuck turn made. */
export interface StuckCall {
  /** Where in the run it was made. */
  readonly path: string;
  /** The tool or operation. */
  readonly name?: string;
  /** Its arguments as JSON text, which may be cut. */
  readonly args?: string;
  /** It is known to have finished. Else it may have taken effect, or not. */
  readonly finished: boolean;
}

/** @public A turn that stopped rather than redo a recorded effect (spec 23 § Versions). */
export interface StuckTurn {
  readonly threadId: string;
  readonly executionId: string;
  /** The ledger path of the step whose recorded effect no longer matches. */
  readonly path: string;
  /** The version the step was recorded under. */
  readonly from: string;
  /** The version the turn was resumed under. */
  readonly to: string;
  /**
   * Names this stop. Passed with the decision, it keeps one that is sent again, or comes late, from
   * settling a later stop, of this turn or another. Absent in records of earlier releases.
   */
  readonly questionId?: string;
  /** Why it stopped, when that is not the change of the flow's version. */
  readonly reason?: string;
  /**
   * All that the code did which a `continue` goes past: it does each again if it comes to it with
   * other arguments. Those that nobody knows the outcome of come first. `reason` names the first few.
   */
  readonly calls?: ReadonlyArray<StuckCall>;
  /**
   * Set when the turn stored the JSON workflow it began under and this harness
   * could not rebuild it, so the turn moved to the harness's own flow.
   */
  readonly rebuild?: FlowRebuildFailure;
}

/** @public Why a stored flow could not be rebuilt (spec 23 § Versions). */
export const FlowRebuildReason = {
  /** The harness's `agentGraph` is not a JSON workflow, so nothing builds a flow from a stored one. */
  NoBuilder: 'no_builder',
  /** What the turn stored is not the flow of its version. */
  Unreadable: 'unreadable',
  /** The stored document no longer validates, or names a tool or agent the harness lacks. */
  BuildFailed: 'build_failed',
  /** The rebuilt flow does not hash to what was stored: it runs a document the stored source does not hold. */
  HashMismatch: 'hash_mismatch',
} as const;

/** @public */
export type FlowRebuildReason = (typeof FlowRebuildReason)[keyof typeof FlowRebuildReason];

/**
 * @public
 * A stored flow this harness could not rebuild for a turn that began under it
 * (spec 23 § Versions): the data of `{name}:flow_rebuild_failed`, and
 * `StuckTurn.rebuild`.
 */
export interface FlowRebuildFailure {
  /** The version the turn began under. */
  readonly version: string;
  readonly reason: FlowRebuildReason;
  /** What went wrong, for a person. */
  readonly message: string;
}

//#endregion
