/**
 * Held tool calls: a call left open for a person (spec 08 § Held tool calls).
 *
 * A call is held when the approver answers `hold`, when a tool that needs
 * approval has no approver, or when a tool returns `hold()` in place of a
 * result. Nothing is written to the conversation for it. Its record sits in
 * storage until a decision passed to `harness.execute()` settles it; then the round walks its calls
 * again, and this time the call has an answer.
 *
 * The record is the whole state, so a held call survives the process: a parked
 * turn resumed on another harness finds the same record and the same answer.
 */

import { storageGetMany } from '@noetic-tools/context';
import type {
  Context,
  HeldCall,
  HeldCallContext,
  HeldCallFailure,
  HeldCallHandler,
  HeldCallSettled,
  HeldFailureHandler,
  HeldResolution,
  ParallelPath,
  StorageAdapter,
  StuckCall,
  ToolApprover,
} from '@noetic-tools/types';
import { NoeticErrorImpl } from '@noetic-tools/types';
import { z } from 'zod';
import { isHarnessClosing, realHarnessOf } from '../util/harness-internals';
import { MAX_TIMER_MS } from '../util/long-timer';
import { emitFrameworkEvent, getBroadcaster } from './broadcaster-utils';
import type { Attempt } from './context-impl';
import {
  APPROVAL_STEP,
  assertRunning,
  ContextImpl,
  callPlace,
  LEFT_BEHIND,
  liveRootOf,
  rootIdOf,
} from './context-impl';
import { INTERRUPT_REASON, isBeneath, placesIn } from './durable/parking';
import { callHash, hashStepInput, holdsOthers } from './durable/step-ledger';
import { ledgerWriteFailed, notBegun, turnStorage } from './durable/turn-storage';
import { GraphRecords } from './graph-records';
import { questionAnswerProblem } from './held-question';
import { createInMemoryStorage } from './in-memory-storage';
import { KeyedQueue } from './keyed-queue';
import type { AcceptedDecision, OnTaking, PathRecord } from './path-records';
import {
  bringsBack,
  decisionOf,
  describePaths,
  heldCallOf,
  MAX_EARLIER,
  MAYBE_A_COPY,
  PathRecords,
  pathPrefix,
} from './path-records';
import type { MayWrite } from './stored-record';
import { always, changeStored, clearStored, clearStoredWhile } from './stored-record';

export type { AcceptedDecision } from './path-records';
export type { MayWrite } from './stored-record';

/** How many held calls are read at once. */
const READ_BATCH = 100;

/** Tries at a compare-and-set before giving way to whatever is stored. */
const RESCOPE_ATTEMPTS = 3;

//#region Types

const ResolutionSchema = z.object({
  /** An approval's answer. */
  action: z
    .enum([
      'allow',
      'deny',
      'guide',
    ])
    .optional(),
  guidance: z.string().optional(),
  /** A held result's value. Present, even as `null`, when `hasOutput` is set. */
  output: z.unknown().optional(),
  hasOutput: z.boolean().optional(),
});

/** An answer that was given under a call's id, to a question that is over. */
const EarlierAnswerSchema = z.object({
  argsHash: z.string(),
  /** Hash of the answer. */
  answer: z.string(),
});
type EarlierAnswer = z.infer<typeof EarlierAnswerSchema>;

/** @internal */
export const HeldRecordSchema = z.object({
  callId: z.string(),
  /** Tells the question from any other one asked under `callId`: the `questionId` hosts see. */
  nonce: z.string().optional(),
  /** What questions before this one under `callId` were answered: see `isCopy`. */
  earlier: z.array(EarlierAnswerSchema).optional(),
  name: z.string(),
  args: z.unknown().default(undefined),
  /** Hash of the call's name and arguments: an answer is for this call and no other. */
  argsHash: z.string(),
  /** Why the call is held: see `HeldCall.reason`. */
  reason: z.enum([
    'approval',
    'result',
    'outcome',
    'question',
  ]),
  dueAt: z.number().optional(),
  onDue: z
    .enum([
      'deny',
      'keep',
    ])
    .optional(),
  /** Passed back by a tool's `hold()`, for whoever answers. */
  request: z.unknown().optional(),
  private: z.literal(true).optional(),
  /** An approval the tool's body asked for. The body reads its answer when it runs again. */
  askedInBody: z.literal(true).optional(),
  /**
   * Hash of the arguments as the caller sent them, before the tool's schema parsed
   * them: tells a call whose schema changed from another call under the same id.
   */
  rawHash: z.string().optional(),
  /**
   * The denial was given to the call, which no longer waits. Kept until the
   * execution's records are cleared, so a run that comes back after its approval rule
   * was relaxed still finds the call denied.
   */
  spent: z.literal(true).optional(),
  /**
   * The turn failed after this denial was given, and its message was sent again: a call that still
   * needs approval is asked about anew.
   */
  sentAgain: z.literal(true).optional(),
  /**
   * It ended with no answer: from here on nobody can give it one, and it is not held. That of a call
   * that a steer skipped stays until the execution's records are cleared, any other is being deleted.
   */
  closed: z.literal(true).optional(),
  /** A run went by its deadline, with no answer until then: it takes none any more. */
  lapsed: z.literal(true).optional(),
  /** The question, on a call held with `reason: 'question'`. */
  question: z
    .object({
      message: z.string(),
      schema: z.record(z.string(), z.unknown()).optional(),
      url: z.string().optional(),
    })
    .optional(),
  /** The nested agent that asked, when not the step's own. */
  scope: z
    .object({
      id: z.string(),
      parentId: z.string().optional(),
      title: z.string().optional(),
    })
    .optional(),
  /** Where in the execution the call is made. */
  place: z.string().optional(),
  /** Where the code runs again from its start that the call is made in: see `ContextImpl.currentSpot`. */
  spot: z.string().optional(),
  /** The round of the model step at `place` that made the call. */
  round: z.number().optional(),
  /** How many answers that no call used it took the place of: see `HeldCalls.askedAgain`. */
  unused: z.number().optional(),
  /** The host was warned that the question comes back: see `REPEATED_AT`. */
  warned: z.literal(true).optional(),
  /** The thread whose turn holds the call. Records of earlier releases do not say. */
  threadId: z.string().optional(),
  resolution: ResolutionSchema.optional(),
  /** The place whose code went on with the answer: it is kept only for when that code runs again. */
  usedAt: z.string().optional(),
  /** Set when the answer comes from the record of the same question that an earlier release made. */
  tookOver: z.boolean().optional(),
  /** Tells the answer from one that the same call was given when it was held before. */
  answerId: z.string().optional(),
  /** A run took the answer up, by reading it or by going on with the execution: no reason to wake a parked turn. */
  taken: z.literal(true).optional(),
  /** A run that had the answer parked without coming to it: see `noteMissed`. */
  missed: z.literal(true).optional(),
});

/** @internal A held call as stored. */
export type HeldRecord = z.infer<typeof HeldRecordSchema>;

/** @internal What an earlier run of a call left in storage. At most one is set. */
export interface PriorHold {
  readonly record?: HeldRecord;
  /** The denial the call was already given. It is no longer held. */
  readonly denied?: HeldRecord;
}

/** @internal What held calls need of a harness: where to keep them, and its clock. */
export interface HoldHost {
  readonly config: {
    readonly name: string;
    readonly storage?: StorageAdapter;
    readonly now?: () => number;
    readonly approveToolCall?: ToolApprover;
    readonly onHeld?: HeldCallHandler;
    readonly onHeldFailed?: HeldFailureHandler;
  };
  /** The thread a context's held calls belong to, when it is a thread's turn. */
  heldThreadOf?(ctx: Context): string | undefined;
  /** Throws `cancelled` when any host aborted the thread's turn that `ctx` is in. */
  checkNotAborted?(ctx: Context): Promise<void>;
  /**
   * Answer a call held under `executionId`, as a decision item does, and wake its
   * thread's turn when that turn is this execution and parked.
   */
  answerHeld?(answer: HeldAnswerRequest): Promise<void>;
}

/** @internal An answer to a held call, for the execution that holds it. */
export interface HeldAnswerRequest {
  readonly executionId: string;
  /** The thread whose turn held the call, when it was a thread's turn. */
  readonly threadId?: string;
  readonly callId: string;
  readonly questionId?: string;
  readonly argsHash: string;
  readonly resolution: HeldResolution;
  readonly durableWake?: boolean;
}

/** Who is told when a call this process announced held stops being held. */
interface HeldWatch {
  readonly executionId: string;
  readonly held: HeldCall;
  readonly controller: AbortController;
  readonly emit: (settled: HeldCallSettled) => void;
}

/** What is held under an id, whatever it is, or the one question in a record. */
type HeldQuestion = string | Pick<HeldRecord, 'callId' | 'nonce'>;

/** @internal How long a hold lasts and what happens when that runs out. */
export interface HoldDue {
  /** What the approver was told that the question is named. */
  questionId?: string;
  dueAt?: number;
  onDue?: 'deny' | 'keep';
}

/**
 * @internal
 * Thrown by an approval seam to say "hold this call". Caught where the call's
 * record can be written; never reaches a caller of the harness.
 */
export class HoldSignal extends Error {
  constructor(readonly due: HoldDue = {}) {
    super('The tool call is held for a person.');
    this.name = 'HoldSignal';
  }
}

/** What tells which answers no call has used. */
interface UnusedOptions {
  /** Whether this run came to the call that was answered, or its work is over. */
  readonly isUsed: (record: HeldRecord) => boolean;
  /** Whether a call of this run asked the question in the record. */
  readonly wasAsked: (record: HeldRecord) => boolean;
  readonly mayWrite: MayWrite;
  /** The questions that no run had asked before this one, by hold id. */
  readonly opened: Set<string>;
  /** Whether this run went on with an earlier run's answer to another question of the same code. */
  readonly hasMovedOn: boolean;
  /** The questions that this run warned of already, by `askedAt`. */
  readonly warned: Set<string>;
}

//#endregion

//#region Helpers

/**
 * @internal
 * At this many answers that runs had and did not use, the host is warned that the question comes back.
 * It is asked all the same: a turn never ends for it, as an answer can still be on its way to its call.
 */
export const REPEATED_AT = 10;

/** How much of a call's arguments is kept to show. */
const MAX_SHOWN = 500;

/** `args` as text for a person to tell the call by. */
export function shownArgs(args: unknown): string {
  const text = JSON.stringify(args) ?? '';
  return text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}…` : text;
}

/** The hash that ties an answer to one call: its tool name and arguments. */
export function heldArgsHash(name: string, args: unknown): string {
  return callHash(name, args);
}

/**
 * @internal
 * Whether two hashed calls were made with the same arguments. The arguments as sent
 * count too, where both sides know them: a schema may parse two calls into values that
 * read the same as JSON (a `Set`, a `Map`).
 */
export function sameArgs(
  a: Pick<HeldRecord, 'argsHash' | 'rawHash'>,
  b: Pick<HeldRecord, 'argsHash' | 'rawHash'>,
): boolean {
  return (
    a.argsHash === b.argsHash &&
    (a.rawHash === undefined || b.rawHash === undefined || a.rawHash === b.rawHash)
  );
}

/** @internal Whether a model step made both calls in the same round, as far as their records say. */
export function sameRound(a: Pick<HeldRecord, 'round'>, b: Pick<HeldRecord, 'round'>): boolean {
  return a.round === undefined || b.round === undefined || a.round === b.round;
}

/** Whether `record` is a question about the same tool as `asked`, at the same spot. */
function isLike(record: HeldRecord, asked: HeldRecord): boolean {
  return record.name === asked.name && record.spot === asked.spot;
}

/** What tells the questions apart that are each warned of once. */
const askedAt = ({ name, spot }: HeldRecord): string =>
  JSON.stringify([
    name,
    spot,
  ]);

const APPROVAL_PLACE = new RegExp(`^(.*)/${APPROVAL_STEP}:[^/]*$`, 's');

/** What a place has after the step: the call, who decides about it, and what those ask. */
const ASKER_ENDS = /(\/!(approver|layers|handler|approve:)[^/]*|(\/round#\d+)?\/call:[^/]*)+$/;

/** The step whose code asked for the approval that is kept at `place` (`ContextImpl.asApproval`). */
function askerOf(place: string | undefined): string | undefined {
  const [, code] = APPROVAL_PLACE.exec(place ?? '') ?? [];
  return code?.replace(ASKER_ENDS, '');
}

/** Whether an earlier release held the call in `asked` as `record`, under the call's own id. */
function isOldRecordOf(record: HeldRecord, asked: HeldRecord): boolean {
  return (
    record.round === undefined &&
    record.callId === callIdIn(asked.callId) &&
    record.place !== undefined &&
    (record.place === asked.place || record.place === askerOf(asked.place)) &&
    record.reason === asked.reason &&
    sameArgs(record, asked)
  );
}

/** Whether `record` is of work that the tool of the call in `held` had started. */
function isWithinCall({ place }: HeldRecord, held: HeldRecord): boolean {
  if (place === undefined || held.place === undefined) {
    return false;
  }
  const call = callPlace(held.round) + (callIdIn(held.callId) ?? held.callId);
  return isBeneath(place, held.place + call);
}

/** How many answers that no call used `left` stands for. */
function countOf(left: ReadonlyArray<HeldRecord>): number {
  return left.reduce((sum, { unused = 0 }) => sum + unused + 1, 0);
}

/** Says so once for a call: `HeldRecord.warned` tells the hosts that come after. */
function warnRepeated({ name, callId }: HeldRecord, unused: number): void {
  console.warn(
    `[noetic] tool '${name}' is up for approval again (call '${callId}'), and ${unused} earlier answers about it are not used so far. Either the input of the work that asks changes between runs, so that no answer matches its call: give that step or model call the same id and input each time. Or the tool does slow work of its own before it asks, and does it again in every run: put that work in a step of its own, so that its result is kept and the calls are asked together.`,
  );
}

function isSameAsk(a: HeldRecord, b: HeldRecord): boolean {
  return sameArgs(a, b) && sameRound(a, b);
}

const IntentSchema = z.object({
  argsHash: z.string(),
  /** Tells it from the same call begun before, or by another harness. */
  nonce: z.string().optional(),
  /** What the call is held under. An earlier release did not note it. */
  heldAs: z.string().optional(),
  /** It is an operation of a connection that code sent. */
  sent: z
    .object({
      /** The name of its tool. */
      name: z.string(),
      place: z.string(),
      /** As its code gave them, with no secret filled in. */
      args: z.unknown().default(undefined),
      /** The idempotency key that it went out under. */
      key: z.string(),
      /** It is known to have finished. Else it may have, or not. */
      isDone: z.literal(true).optional(),
    })
    .optional(),
  /** Where the step is that made the call, when what it is held under does not say. */
  place: z.string().optional(),
  /** The tool that was called, and its arguments as text, which may be cut. */
  name: z.string().optional(),
  shown: z.string().optional(),
  /** The work that the run had come to by then, with no result (`StepLedger.besideOf`). */
  beside: z.array(z.string()).optional(),
  /** Of an agent's call: which of its equal calls it is. */
  madeBy: z
    .object({
      place: z.string(),
      call: z.string(),
      nth: z.number(),
    })
    .optional(),
  /** Of such a call: where the code of its tool runs. */
  code: z.string().optional(),
});
type Intent = z.infer<typeof IntentSchema>;

function intentPrefix(executionId: string): string {
  return `execution:${executionId}:intent:`;
}

/** How often a live turn re-reads held calls that another process may have answered. */
export const HELD_POLL_MS = 2e3;

function heldPrefix(executionId: string): string {
  return `execution:${executionId}:held:`;
}

function refused(callId: string, reason: string): NoeticErrorImpl {
  return new NoeticErrorImpl({
    kind: 'hold_refused',
    callId,
    reason,
  });
}

/** Why `answer` is for something other than the question in `record`. */
function whyNotMeant(
  record: HeldRecord,
  answer: {
    questionId?: string;
    argsHash?: string;
    private?: boolean;
  },
): string | undefined {
  if (record.private === true && answer.private !== true) {
    return 'the call is held for an internal resolver';
  }
  if (answer.argsHash !== undefined && answer.argsHash !== record.argsHash) {
    return 'the answer is for a call with different arguments';
  }
  const { questionId } = answer;
  return questionId !== undefined && questionId !== record.nonce
    ? 'the answer is for another question that was asked under this id'
    : undefined;
}

/** Why `record` cannot take `resolution`: it takes no answer any more, or another kind. */
function whyRefused(
  record: HeldRecord,
  resolution: NonNullable<HeldRecord['resolution']>,
): string | undefined {
  if (record.lapsed) {
    return 'its deadline passed with no answer';
  }
  // An unknown outcome takes either answer: "it landed, here is the result", or
  // a decision on whether to run it again.
  if (record.reason === 'outcome') {
    return undefined;
  }
  if (record.reason === 'question') {
    if (resolution.hasOutput === true) {
      const problem = questionAnswerProblem(record.question, resolution.output);
      return problem ? `the answer does not fit the question: ${problem}` : undefined;
    }
    return resolution.action === 'deny'
      ? undefined
      : 'a question takes an answer (output) or deny, not an approval';
  }
  if ((record.reason === 'result') === (resolution.hasOutput === true)) {
    return undefined;
  }
  return record.reason === 'result'
    ? 'the call waits for a result, not an approval'
    : 'the call waits for an approval, not a result';
}

/**
 * @internal
 * Whether the call ran out unanswered. Not by the clock: a deadline only counts once a run has put
 * it on the record (`HeldCalls.prior`), since until then an answer can land.
 */
export function hasLapsed(record: HeldRecord): boolean {
  // A denial that an earlier release left says no more than that there was no answer.
  return record.resolution === undefined && (record.lapsed === true || record.spent === true);
}

/** Whether `record` is a denied approval: a person refused it, or it ran out. */
export function isDenied(record: HeldRecord): boolean {
  if (record.reason !== 'approval') {
    return false;
  }
  return record.resolution === undefined ? hasLapsed(record) : record.resolution.action !== 'allow';
}

/** Whether the record of a call that ended `by` is kept: a denial, and a call that was skipped. */
function staysOnRecord({ denied }: PriorHold, by: HeldCallSettled['by'] | undefined): boolean {
  return by === 'skipped' || (by === undefined && denied !== undefined);
}

/** The same question: everything but who asks and any answer is unchanged. */
function sameQuestion(before: HeldRecord, after: HeldRecord): boolean {
  return JSON.stringify(questionPart(before)) === JSON.stringify(questionPart(after));
}

/** The held call that is stored as `raw`, or the denial that is left of it. */
function heldIn(raw: unknown): PriorHold {
  const stored = HeldRecordSchema.safeParse(raw).data;
  if (!stored || stored.closed) {
    return {};
  }
  return stored.spent
    ? {
        denied: stored,
      }
    : {
        record: stored,
      };
}

const NonceSchema = z.object({
  nonce: z.string().optional(),
});

/** What tells the held call or intent stored as `raw` from another one under the same key. */
function nonceOf(raw: unknown): string | undefined {
  return NonceSchema.safeParse(raw).data?.nonce;
}

function answerHash(resolution: HeldRecord['resolution']): string {
  return hashStepInput(resolution) ?? '';
}

const AnsweredSchema = z.object({
  earlier: z.array(EarlierAnswerSchema).optional(),
  argsHash: z.string().optional(),
  resolution: ResolutionSchema.optional(),
});

const OwnerPlaceSchema = z.object({
  ownerPlace: z.string().optional(),
  place: z.string().optional(),
  code: z.string().optional(),
  sent: z
    .object({
      place: z.string().optional(),
    })
    .optional(),
  madeBy: z
    .object({
      place: z.string().optional(),
    })
    .optional(),
});

function ownerPlaceOf(raw: unknown): string | undefined {
  const parsed = OwnerPlaceSchema.safeParse(raw).data;
  return (
    parsed?.place ??
    parsed?.sent?.place ??
    parsed?.madeBy?.place ??
    parsed?.code ??
    parsed?.ownerPlace
  );
}

/** What a question that comes after `raw` under the same id has to know of the answers before it. */
function answersIn(raw: unknown):
  | {
      earlier: EarlierAnswer[];
    }
  | undefined {
  const { earlier = [], argsHash, resolution } = AnsweredSchema.safeParse(raw).data ?? {};
  if (argsHash === undefined || !resolution) {
    return earlier.length > 0
      ? {
          earlier,
        }
      : undefined;
  }
  const last: EarlierAnswer = {
    argsHash,
    answer: answerHash(resolution),
  };
  return {
    earlier: [
      ...earlier.filter((one) => one.argsHash !== argsHash || one.answer !== last.answer),
      last,
    ].slice(-MAX_EARLIER),
  };
}

/**
 * Whether `answer` may be one that an earlier question under the call's id was given, delivered
 * again. It must not approve a call nobody was asked about. One that names its question is none.
 */
function isCopy(
  record: HeldRecord,
  answer: {
    questionId?: string;
    argsHash?: string;
  },
  resolution: HeldRecord['resolution'],
): boolean {
  if (answer.questionId !== undefined || record.private) {
    return false;
  }
  const hash = answerHash(resolution);
  const { earlier = [] } = record;
  return (
    earlier.length >= MAX_EARLIER ||
    earlier.some(
      (one) =>
        one.answer === hash && (answer.argsHash === undefined || answer.argsHash === one.argsHash),
    )
  );
}

/** `isOurs`, but never of a record that took the place of the one first read. */
function ofFirstRead(isOurs: (raw: unknown) => boolean): (raw: unknown) => boolean {
  let nonce: string | undefined;
  return (raw) => {
    nonce ??= nonceOf(raw);
    return nonceOf(raw) === nonce && isOurs(raw);
  };
}

function questionPart(record: HeldRecord): Partial<HeldRecord> {
  const {
    resolution: _resolution,
    answerId: _answerId,
    taken: _taken,
    missed: _missed,
    lapsed: _lapsed,
    usedAt: _usedAt,
    tookOver: _tookOver,
    scope: _scope,
    place: _place,
    round: _round,
    ...question
  } = record;
  return question;
}

/** @internal The part of a held call's record that says where in the execution `ctx` makes it. */
export function placeIn(ctx: Context): Pick<HeldRecord, 'place' | 'spot'> {
  return ctx instanceof ContextImpl
    ? {
        place: ctx.currentPath(),
        spot: ctx.currentSpot(),
      }
    : {};
}

/** Whether the call has an answer that no run has taken up. */
function isNews(record: HeldRecord): boolean {
  return record.resolution !== undefined && record.taken !== true;
}

function sameResolution(a: HeldRecord['resolution'], b: HeldRecord['resolution']): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function toResolutionRecord(resolution: HeldResolution): NonNullable<HeldRecord['resolution']> {
  if ('action' in resolution) {
    return {
      action: resolution.action,
      ...(resolution.guidance === undefined
        ? {}
        : {
            guidance: resolution.guidance,
          }),
    };
  }
  return {
    output: resolution.output,
    hasOutput: true,
  };
}

function watchKey(executionId: string, callId: string): string {
  return `${executionId}\u0000${callId}`;
}

function settledOf(held: HeldCall, by: HeldCallSettled['by']): HeldCallSettled {
  return {
    callId: held.callId,
    name: held.name,
    argsHash: held.argsHash,
    reason: held.reason,
    by,
  };
}

/** Why a record that is being closed stopped being held, as the record says. */
function settledByOf(record: HeldRecord | undefined): HeldCallSettled['by'] {
  if (record?.resolution !== undefined) {
    return 'answer';
  }
  if (record && hasLapsed(record)) {
    return 'due';
  }
  return 'cancelled';
}

/**
 * Whether a watched call is still the question shown: held and unanswered. Anything else means another harness settled it.
 */
function stillShown(record: HeldRecord | undefined, held: HeldCall): boolean {
  return (
    record !== undefined && record.resolution === undefined && isSameShown(toHeldCall(record), held)
  );
}

/** Whether both are one question as a person is shown it. */
function isSameShown(one: HeldCall, other: HeldCall): boolean {
  return (
    one.questionId === other.questionId &&
    one.argsHash === other.argsHash &&
    one.reason === other.reason
  );
}

/** A held record as hosts see it. */
export function toHeldCall(record: HeldRecord): HeldCall {
  return {
    callId: record.callId,
    ...(record.nonce !== undefined && {
      questionId: record.nonce,
    }),
    name: record.name,
    args: record.args,
    argsHash: record.argsHash,
    reason: record.reason,
    ...(record.dueAt === undefined
      ? {}
      : {
          dueAt: record.dueAt,
        }),
    ...(record.onDue === undefined
      ? {}
      : {
          onDue: record.onDue,
        }),
    ...(record.request === undefined
      ? {}
      : {
          request: record.request,
        }),
    ...(record.question === undefined
      ? {}
      : {
          question: record.question,
        }),
    ...(record.scope === undefined
      ? {}
      : {
          scope: record.scope,
        }),
  };
}

//#endregion

//#region HeldCalls

/** @internal One harness's held calls: their records, and who is waiting on them here. */
export class HeldCalls {
  private readonly waiters = new Map<string, Set<() => void>>();
  /** Calls announced held in this process, by execution and call. */
  private readonly watches = new Map<string, HeldWatch>();
  /** Watched calls this process is closing: a sweep leaves them to `close`. */
  private readonly closing = new Set<string>();
  /** Re-reads watched calls on shared storage, which another harness may settle. */
  private sweeper: ReturnType<typeof setInterval> | undefined;
  /** The paths of open graphs: a failed one is held like a call. */
  readonly paths: PathRecords;
  /** The open graphs that take additions. */
  readonly graphs: GraphRecords;

  /** The executions that run here under a turn's lease, which storage that fails cuts. */
  readonly leased = new Set<string>();
  /**
   * By execution that runs here as a thread's turn: puts decisions on that turn's record. It is
   * done before storage says that they were taken up, so what is on neither no longer counts
   * (spec 23 § Which options a turn runs with).
   */
  readonly recorders = new Map<string, (names: ReadonlyArray<string>) => Promise<void>>();
  private readonly storage: StorageAdapter;

  constructor(
    storage: StorageAdapter,
    private readonly clock: () => number,
  ) {
    this.storage = turnStorage(storage, (key) =>
      [
        ...this.leased,
      ].find((id) => key.startsWith(`execution:${id}:`)),
    );
    const onTaking: OnTaking = (executionId, names) => this.recordTaking(executionId, names);
    this.paths = new PathRecords(storage, onTaking);
    this.graphs = new GraphRecords(storage, this.paths, onTaking, this.clock);
  }

  private async recordTaking(
    executionId: string,
    names: ReadonlyArray<string | undefined>,
  ): Promise<void> {
    try {
      await this.recorders.get(executionId)?.(names.filter((name) => name !== undefined));
    } catch (error) {
      throw this.leased.has(executionId) ? ledgerWriteFailed(executionId, 'decided', error) : error;
    }
  }

  now(): number {
    return this.clock();
  }

  /** The record of `callId`, when the call is held. */
  async load(executionId: string, callId: string): Promise<HeldRecord | undefined> {
    return (await this.read(`${heldPrefix(executionId)}${callId}`)).record;
  }

  /**
   * The record of `callId` when it ended with no answer. It is no held call: what this says is
   * whether the tool had begun (`hasBegun`), for a round that was cut off before it was on record.
   */
  async closed(executionId: string, callId: string): Promise<HeldRecord | undefined> {
    const raw = await this.storage.get<unknown>(`${heldPrefix(executionId)}${callId}`);
    const { data } = HeldRecordSchema.safeParse(raw);
    return data?.closed ? data : undefined;
  }

  private async read(key: string) {
    const raw = await this.storage.get<unknown>(key);
    return {
      raw,
      ...heldIn(raw),
    };
  }

  /**
   * What the run goes by for `callId`: its held record, or the denial it was given. An unanswered
   * call whose deadline has passed is put on record as such first. An answer that lands before that
   * counts, and one that comes after it is refused.
   */
  async prior(executionId: string, callId: string, mayWrite: MayWrite): Promise<PriorHold> {
    const key = `${heldPrefix(executionId)}${callId}`;
    const { record, denied } = await this.read(key);
    if (!record || record.resolution || record.lapsed || !isOverdue(record, this.now())) {
      return {
        record,
        denied,
      };
    }
    const lapsed: HeldRecord = {
      ...record,
      lapsed: true,
    };
    if (!mayWrite()) {
      return {
        record: lapsed,
      };
    }
    await this.exclusive(executionId, callId, () =>
      this.changeOne(executionId, callId, (current) =>
        mayWrite() && !current.resolution && sameQuestion(record, current)
          ? {
              ...current,
              lapsed: true,
            }
          : undefined,
      ),
    );
    return this.prior(executionId, callId, mayWrite);
  }

  /** Answers being taken, by execution and call, so two never overlap. */
  private readonly answering = new KeyedQueue();

  /** Every held call of an execution. */
  async list(executionId: string): Promise<HeldRecord[]> {
    const found: HeldRecord[] = [];
    for await (const record of this.each(executionId)) {
      found.push(record);
    }
    return found;
  }

  /**
   * The held calls of an execution. They are read in batches, each when it is asked for: a call that
   * was settled leaves a mark until the execution is over, and only its value tells it from a call.
   */
  private async *each(executionId: string): AsyncGenerator<HeldRecord> {
    const keys = await this.storage.list(heldPrefix(executionId));
    for (let at = 0; at < keys.length; at += READ_BATCH) {
      const batch = keys.slice(at, at + READ_BATCH);
      const found = await storageGetMany<unknown>(this.storage, batch);
      for (const key of batch) {
        const { record } = heldIn(found.get(key));
        if (record) {
          yield record;
        }
      }
    }
  }

  /** Live path records of `executionId`, filtering out stale or compacted ghost records. */
  private async livePaths(executionId: string): Promise<PathRecord[]> {
    return this.graphs.filterLivePaths(executionId, await this.paths.list(executionId));
  }

  /** Whether any live path this flow lacks could go on now (filtering out compacted ghosts). */
  async isLeftUndone(executionId: string, hasPath: (callId: string) => boolean): Promise<boolean> {
    return this.paths.isLeftUndone(executionId, hasPath, await this.livePaths(executionId));
  }

  /** What waits for a person: the calls held without an answer, and the paths held after a failure. */
  async unanswered(executionId: string): Promise<HeldCall[]> {
    const calls = (await this.list(executionId))
      .filter((record) => !record.private && !record.resolution && !record.lapsed)
      .map(toHeldCall);
    const paths = (await this.livePaths(executionId))
      .filter((record) => record.state === 'held')
      .map(heldCallOf);
    return [
      ...calls,
      ...paths,
    ];
  }

  /** The thread whose turn holds the call or the path `name`, when its record says. */
  async threadOf(executionId: string, name: string): Promise<string | undefined> {
    const { record } = await this.read(`${heldPrefix(executionId)}${name}`);
    if (record) {
      return record.threadId;
    }
    const paths = await this.livePaths(executionId);
    return paths.find(({ callId, id }) => callId === name || id === name)?.threadId;
  }

  /** How each path of the execution's open graphs stands. */
  async describePaths(executionId: string): Promise<ParallelPath[]> {
    return describePaths(await this.livePaths(executionId));
  }

  /** Whether a decision, or a change to an open graph, landed since a run last took the execution up. */
  async hasAnswer(executionId: string): Promise<boolean> {
    // Each answer to a turn asks this, so it reads no further than the first.
    for await (const record of this.each(executionId)) {
      if (isNews(record)) {
        return true;
      }
    }
    return (
      (await this.livePaths(executionId)).some(bringsBack) ||
      (await this.graphs.hasNews(executionId))
    );
  }

  /** The names of the decisions about the execution that no run has taken up or heard. */
  async untaken(executionId: string): Promise<ReadonlySet<string>> {
    const answers = (await this.list(executionId)).filter(isNews);
    const paths = (await this.livePaths(executionId)).filter((path) => path.isNews);
    const names = [
      ...answers.map(({ answerId }) => answerId),
      ...paths.map(decisionOf),
      ...(await this.graphs.untaken(executionId)),
    ];
    return new Set(names.filter((name) => name !== undefined));
  }

  /**
   * Note that a run took the execution up: what was decided before is no reason to wake
   * it again. An answer stays for the call it is for, which may sit in a path that is
   * held and so is only asked for once the path runs again. What was decided since another
   * harness took the turn over is that one's to take up. Resolves the records of the execution.
   */
  async acknowledge(
    executionId: string,
    mayWrite: MayWrite = always,
  ): Promise<ReadonlyArray<HeldRecord>> {
    await this.paths.acknowledge(executionId, mayWrite);
    await this.graphs.acknowledgeAll(executionId, mayWrite);
    const records = await this.list(executionId);
    for (const answered of mayWrite() ? records.filter(isNews) : []) {
      await this.take(executionId, answered);
    }
    return records;
  }

  /** Note of each answer that no run has used that a run went by it, which came to those `reached`. */
  async noteMissed(
    executionId: string,
    reached: ReadonlySet<string>,
    mayWrite: MayWrite,
  ): Promise<void> {
    const isMissed = (record: HeldRecord): boolean =>
      record.taken === true &&
      record.resolution !== undefined &&
      record.usedAt === undefined &&
      record.missed === undefined;
    for (const answered of await this.list(executionId)) {
      const { callId } = answered;
      if (reached.has(callId) || !isMissed(answered)) {
        continue;
      }
      await this.exclusive(executionId, callId, () =>
        this.changeOne(executionId, callId, (record) =>
          mayWrite() && isMissed(record) && sameQuestion(answered, record)
            ? {
                ...record,
                missed: true,
              }
            : undefined,
        ),
      );
    }
  }

  /**
   * Note on the denials that the steps of an execution were given that its turn, which failed, is sent
   * again (`HeldRecord.sentAgain`). One that a person gives after that has no such note.
   */
  async noteSentAgain(executionId: string, mayWrite: MayWrite): Promise<void> {
    const prefix = heldPrefix(executionId);
    // A step's call is held under its path.
    for (const key of await this.storage.list(`${prefix}/`)) {
      await this.exclusive(executionId, key.slice(prefix.length), () =>
        changeStored(this.storage, key, HeldRecordSchema, (record) =>
          mayWrite() && record?.spent && !record.sentAgain
            ? {
                ...record,
                sentAgain: true as const,
              }
            : undefined,
        ),
      );
    }
  }

  /** What a cleared intent record leaves on `swap` storage so compaction can sweep `holdIdAt` keys. */
  private leaveOwner(raw: unknown): object | undefined {
    const ownerPlace = this.storage.swap ? ownerPlaceOf(raw) : undefined;
    return ownerPlace !== undefined
      ? {
          ownerPlace,
        }
      : undefined;
  }

  /** What a cleared held/intent record leaves on `swap` storage so compaction can sweep `holdIdAt` keys. */
  private leaveHeld(raw: unknown): object | undefined {
    const answers = answersIn(raw);
    const ownerPlace = this.storage.swap ? ownerPlaceOf(raw) : undefined;
    if (!answers && ownerPlace === undefined) {
      return undefined;
    }
    return {
      ...answers,
      ...(ownerPlace !== undefined && {
        ownerPlace,
      }),
    };
  }

  /**
   * Drop the denials that calls under `paths` were given: a person lets a path run again, so
   * those calls are put to a person again too, or it was dropped.
   */
  async forgetDenials(
    executionId: string,
    paths: ReadonlyArray<string>,
    mayWrite: MayWrite,
  ): Promise<void> {
    const prefix = heldPrefix(executionId);
    for (const key of await this.storage.list(prefix)) {
      const callId = key.slice(prefix.length);
      if (!paths.some((path) => callId.startsWith(`${path}/`))) {
        continue;
      }
      await this.exclusive(executionId, callId, async () => {
        await clearStored(this.storage, key, {
          isOurs: ofFirstRead((raw) => mayWrite() && heldIn(raw).denied !== undefined),
          leave: (raw) => this.leaveHeld(raw),
        });
      });
    }
  }

  /** Note that a run took `answered` up. Its record is kept. */
  take(executionId: string, answered: HeldRecord): Promise<void> {
    const { callId } = answered;
    return this.exclusive(executionId, callId, async () => {
      await this.changeOne(executionId, callId, (record) =>
        isNews(record) && sameQuestion(answered, record)
          ? {
              ...record,
              taken: true,
            }
          : undefined,
      );
    });
  }

  /** Note that the work at `usedAt` goes on with the answer in `answered`, which stays on record. */
  async use(
    executionId: string,
    answered: HeldRecord,
    {
      usedAt,
      mayWrite,
    }: {
      usedAt: string;
      mayWrite: MayWrite;
    },
  ): Promise<void> {
    const { callId } = answered;
    await this.exclusive(executionId, callId, () =>
      this.changeOne(executionId, callId, (record) =>
        mayWrite() && record.usedAt !== usedAt && sameQuestion(answered, record)
          ? {
              ...record,
              taken: true,
              usedAt,
            }
          : undefined,
      ),
    );
    this.noteAnswered(executionId, callId);
  }

  /** Changes the record of a held call. An answer that no run took up is noted first. */
  private async changeOne(
    executionId: string,
    callId: string,
    next: (record: HeldRecord) => HeldRecord | undefined,
  ): Promise<void> {
    await changeStored(
      this.storage,
      `${heldPrefix(executionId)}${callId}`,
      HeldRecordSchema,
      (record) => (record && !record.spent && !record.closed ? next(record) : undefined),
      async (record) => {
        if (record && isNews(record)) {
          await this.recordTaking(executionId, [
            record.answerId,
          ]);
        }
      },
    );
  }

  private readonly activeWaiters = new Map<symbol, string>();
  private readonly waiterListeners = new Set<() => void>();

  /** Register a context currently suspended in `waitOnHeldCalls` (waiting on a non-overdue hold). */
  enterActiveWaiter(threadId: string): () => void {
    const token = Symbol('held-waiter');
    this.activeWaiters.set(token, threadId);
    this.notifyWaiterChange();
    return () => {
      this.activeWaiters.delete(token);
    };
  }

  /** Thread ids currently suspended inside `waitOnHeldCalls` waiting on a person or future deadline. */
  activeWaiterThreads(): ReadonlySet<string> {
    return new Set(this.activeWaiters.values());
  }

  /** Notify close-drain listeners that a held-call waiter or blocked-on edge was added. */
  notifyWaiterChange(): void {
    for (const listener of [
      ...this.waiterListeners,
    ]) {
      listener();
    }
  }

  /** Resolves the next time a held-call waiter or blocked-on edge is registered. */
  whenWaiterAdded(): {
    promise: Promise<void>;
    cancel: () => void;
  } {
    let listener: (() => void) | undefined;
    const promise = new Promise<void>((resolve) => {
      listener = () => {
        if (listener) {
          this.waiterListeners.delete(listener);
        }
        resolve();
      };
      this.waiterListeners.add(listener);
    });
    return {
      promise,
      cancel: () => {
        if (listener) {
          this.waiterListeners.delete(listener);
        }
      },
    };
  }

  /**
   * Hold a call. A call already held for the same thing keeps its record, and with
   * it any answer. A record held for another reason is an earlier stage of the call
   * (its approval, since given) and is replaced: a call is held for one thing at a
   * time, and an old answer must not pass for the new question.
   */
  open(executionId: string, record: HeldRecord, mayWrite: MayWrite = always): Promise<HeldRecord> {
    // In line with this process's renamings and answers of the call.
    return this.exclusive(executionId, record.callId, () =>
      this.openOne(executionId, record, mayWrite),
    );
  }

  /**
   * `asked` as it goes on record, given what a person has answered already and no call has used.
   *
   * An answer that this run has not come to may be for work that started over: its tool was
   * redeployed, say, or what it is given has a random value in it. Or its call is still to be made,
   * after something that core does not see. So the question is asked, and only the number of those
   * that a run went by tells that it may be asked without end, which the host is warned of once. An
   * answer to another call of the tool made at the same place is dropped, and counts on: it starts no
   * tool later.
   */
  async askedAgain(
    executionId: string,
    asked: HeldRecord,
    options: UnusedOptions,
  ): Promise<HeldRecord> {
    const { isUsed, wasAsked, mayWrite, opened } = options;
    const records = await this.list(executionId);
    const own = records.find(({ callId }) => callId === asked.callId);
    if (own && isSameAsk(own, asked)) {
      return asked;
    }
    const old = records.find(
      (record) =>
        isOldRecordOf(record, asked) &&
        !wasAsked(record) &&
        !records.some((other) => other.tookOver && isOldRecordOf(record, other)),
    );
    if (old) {
      return this.takeOver(executionId, asked, old, mayWrite);
    }
    if (!own) {
      opened.add(asked.callId);
    }
    const left = await this.unusedAnswers(executionId, asked, {
      isUsed,
      records,
    });
    const replaced = left.filter(({ place }) => place === asked.place);
    for (const { callId } of replaced) {
      await this.close(executionId, callId, undefined, mayWrite);
    }
    const unused = countOf(replaced) + (own?.resolution ? 0 : (own?.unused ?? 0));
    const wasWarned = records.some((record) => record.warned && isLike(record, asked));
    const isWarned = wasWarned || (await this.warnOnce(executionId, asked, left, options));
    return {
      ...asked,
      ...(unused > 0 && {
        unused,
      }),
      ...(isWarned && {
        warned: true,
      }),
    };
  }

  /**
   * Whether this run warned the host that the question `asked` comes back, which it does here once
   * the answers `left` count enough.
   */
  private async warnOnce(
    executionId: string,
    asked: HeldRecord,
    left: ReadonlyArray<HeldRecord>,
    { hasMovedOn, mayWrite, warned }: UnusedOptions,
  ): Promise<boolean> {
    const count = countOf(left);
    // Questions that come at the same time do not see each other's record yet.
    const isNew = !warned.has(askedAt(asked));
    // A run that went on with an answer can be on its way to the others.
    if (count >= REPEATED_AT && isNew && !hasMovedOn) {
      warned.add(askedAt(asked));
      warnRepeated(asked, count);
      // The question can be answered and gone, and those that count are still there.
      await this.noteWarned(executionId, left, mayWrite);
    }
    return warned.has(askedAt(asked));
  }

  /** Notes on the answers `left` that the host was warned of them. */
  private async noteWarned(
    executionId: string,
    left: ReadonlyArray<HeldRecord>,
    mayWrite: MayWrite,
  ): Promise<void> {
    for (const answered of left) {
      const { callId } = answered;
      await this.exclusive(executionId, callId, () =>
        this.changeOne(executionId, callId, (record) =>
          mayWrite() && sameQuestion(answered, record)
            ? {
                ...record,
                warned: true,
              }
            : undefined,
        ),
      ).catch(() => undefined);
    }
  }

  private async unusedAnswers(
    executionId: string,
    asked: HeldRecord,
    {
      isUsed,
      records,
    }: {
      isUsed: UnusedOptions['isUsed'];
      records: ReadonlyArray<HeldRecord>;
    },
  ): Promise<HeldRecord[]> {
    // A call that waits for a person itself is not at what its tool had asked.
    const open = records.filter(({ resolution, lapsed }) => !resolution && !lapsed);
    const left: HeldRecord[] = [];
    for (const record of records) {
      const isOther = record.callId !== asked.callId;
      if (
        record.resolution !== undefined &&
        isLike(record, asked) &&
        !open.some((held) => isWithinCall(record, held)) &&
        !(isOther && isUsed(record)) &&
        // One that this run was given first can still be on its way.
        (record.missed || record.place === asked.place) &&
        !(await this.isInUse(executionId, record))
      ) {
        left.push(record);
      }
    }
    return left;
  }

  /** `asked` with the answer that `old`, the same question as an earlier release held it, has. */
  private async takeOver(
    executionId: string,
    asked: HeldRecord,
    old: HeldRecord,
    mayWrite: MayWrite,
  ): Promise<HeldRecord> {
    const isOpen =
      old.resolution === undefined &&
      (await this.close(executionId, old.callId, 'skipped', mayWrite));
    const answered = isOpen ? undefined : await this.load(executionId, old.callId);
    if (!answered) {
      return asked;
    }
    // The new record comes first: when the host dies in between, the answer is there twice, not lost.
    const taken = await this.open(
      executionId,
      {
        ...asked,
        threadId: answered.threadId,
        resolution: answered.resolution,
        answerId: answered.answerId,
        taken: true,
        tookOver: true,
      },
      mayWrite,
    );
    await this.close(executionId, old.callId, 'answer', mayWrite);
    return taken;
  }

  /** Drop what `record` took its answer from, if a host died before it did: it answers nothing else. */
  private async dropTakenOver(
    executionId: string,
    record: HeldRecord | undefined,
    mayWrite: MayWrite,
  ): Promise<void> {
    const oldId = record?.tookOver ? callIdIn(record.callId) : undefined;
    const old = oldId === undefined ? undefined : await this.load(executionId, oldId);
    if (record && old && isOldRecordOf(old, record)) {
      await this.close(executionId, old.callId, 'answer', mayWrite);
    }
  }

  /** Whether something went on with the answer in `record`: code that asked for it, or its tool, which began. */
  private async isInUse(executionId: string, record: HeldRecord): Promise<boolean> {
    return (
      record.usedAt !== undefined ||
      (record.reason === 'approval' &&
        !record.askedInBody &&
        (await this.wasStarted(executionId, record.callId, record.argsHash)))
    );
  }

  private async openOne(
    executionId: string,
    asked: HeldRecord,
    mayWrite: MayWrite,
  ): Promise<HeldRecord> {
    const key = `${heldPrefix(executionId)}${asked.callId}`;
    const question: HeldRecord = {
      ...asked,
      nonce: asked.nonce ?? crypto.randomUUID(),
    };
    for (let attempt = 0; attempt <= RESCOPE_ATTEMPTS; attempt += 1) {
      const { raw, record: existing } = await this.read(key);
      const record: HeldRecord = {
        ...question,
        ...answersIn(raw),
      };
      if (!mayWrite()) {
        return record;
      }
      if (
        existing &&
        isSameAsk(existing, record) &&
        existing.reason === record.reason &&
        existing.private === record.private
      ) {
        const renamed = await this.rescopeOne(
          executionId,
          record.callId,
          record.scope,
          mayWrite,
          existing,
        );
        if (renamed && sameQuestion(existing, renamed)) {
          return renamed;
        }
        continue;
      }
      if (existing && isNews(existing)) {
        await this.recordTaking(executionId, [
          existing.answerId,
        ]);
      }
      // Compare-and-set when available so a stale writer cannot overwrite a
      // concurrent hold or an accepted answer.
      if (!this.storage.swap) {
        await this.storage.set(key, record);
        return record;
      }
      if (await this.storage.swap(key, raw, record)) {
        return record;
      }
    }
    throw refused(asked.callId, 'the call kept changing while it was being held');
  }

  /**
   * Name who asks a still-unanswered hold as this host sees it (a nested
   * agent's scope is per host), keeping its id and everything else. Never
   * writes over an answer, nor renames a question that replaced the one first
   * read: a compare-and-set that loses re-reads. Resolves with the record as it
   * now stands.
   */
  rescope(
    executionId: string,
    callId: string,
    scope: HeldRecord['scope'],
    mayWrite: MayWrite = always,
  ): Promise<HeldRecord | undefined> {
    // In line with this process's answers to the call: on storage without
    // `swap`, nothing else keeps a rescope from writing over one.
    return this.exclusive(executionId, callId, () =>
      this.rescopeOne(executionId, callId, scope, mayWrite),
    );
  }

  private async rescopeOne(
    executionId: string,
    callId: string,
    scope: HeldRecord['scope'],
    mayWrite: MayWrite,
    question?: HeldRecord,
  ): Promise<HeldRecord | undefined> {
    const key = `${heldPrefix(executionId)}${callId}`;
    let asked = question;
    for (let attempt = 0; attempt < RESCOPE_ATTEMPTS; attempt += 1) {
      const { raw, record: current } = await this.read(key);
      if (!mayWrite() || !current || current.resolution !== undefined) {
        return current;
      }
      if (asked && !sameQuestion(asked, current)) {
        return current;
      }
      asked = current;
      if (JSON.stringify(current.scope) === JSON.stringify(scope)) {
        return current;
      }
      const { scope: _previous, ...rest } = current;
      const next: HeldRecord = {
        ...rest,
        ...(scope === undefined
          ? {}
          : {
              scope,
            }),
      };
      // Compare-and-set: an answer that lands meanwhile is never written over.
      if (!this.storage.swap) {
        await this.storage.set(key, next);
        return next;
      }
      if (await this.storage.swap(key, raw, next)) {
        return next;
      }
    }
    return await this.load(executionId, callId);
  }

  /** Where storage keeps every held call and intent of an execution. */
  async keysOf(executionId: string): Promise<string[]> {
    const found = await Promise.all(
      [
        heldPrefix(executionId),
        intentPrefix(executionId),
      ].map((prefix) => this.storage.list(prefix)),
    );
    return found.flat();
  }

  /** Drop what was asked under `callIds`, answered or not. */
  async dropAsked(executionId: string, callIds: ReadonlyArray<string>): Promise<void> {
    for (const callId of callIds) {
      await this.close(executionId, callId, 'cancelled');
    }
  }

  /** Drop every held call, intent, path and open graph of an execution that is over or abandoned. */
  async clear(executionId: string): Promise<void> {
    this.settleWatches(executionId);
    await this.graphs.clear(executionId);
    const paths = pathPrefix(executionId);
    await this.paths.clear(
      executionId,
      (await this.storage.list(paths)).map((key) => key.slice(paths.length)),
    );
    await this.dropAll(executionId, (key) => this.storage.delete(key));
  }

  /** The same, for a turn that runs again from the top. `verify` is as in `GraphRecords.restart`. */
  async restart(executionId: string, verify: () => Promise<void>): Promise<void> {
    this.settleWatches(executionId);
    await this.graphs.restart(executionId, verify);
    await this.dropAll(executionId, (key) =>
      clearStoredWhile(this.storage, key, {
        verify,
        leave: answersIn,
      }),
    );
  }

  /** Nobody waits for the answer to a call that this process announced any more. */
  settleWatches(executionId: string): void {
    for (const key of [
      ...this.watches.keys(),
    ]) {
      if (key.startsWith(`${executionId}\u0000`)) {
        this.settleWatch(key, 'cancelled');
      }
    }
  }

  /** Has `drop` take away every held call and intent, in line with this process's changes to it. */
  private async dropAll(
    executionId: string,
    drop: (key: string) => Promise<unknown>,
  ): Promise<void> {
    const held = heldPrefix(executionId);
    await Promise.all(
      (await this.keysOf(executionId)).map((key) =>
        key.startsWith(held)
          ? this.exclusive(executionId, key.slice(held.length), () => drop(key))
          : drop(key),
      ),
    );
  }

  /** Drop the calls held beneath `path`, which nothing there will make any more. */
  async dropWithin(executionId: string, path: string, mayWrite: MayWrite): Promise<void> {
    for (const { callId, place } of await this.list(executionId)) {
      if (place !== undefined && isBeneath(place, path)) {
        await this.close(executionId, callId, 'cancelled', mayWrite);
      }
    }
  }

  /** Forget paths of an open graph that is over; one still held is held no more. */
  async dropPaths(
    executionId: string,
    records: ReadonlyArray<PathRecord>,
    mayWrite: MayWrite,
  ): Promise<void> {
    for (const { callId } of records) {
      this.settleWatch(watchKey(executionId, callId), 'cancelled');
    }
    await this.paths.drop(executionId, records, mayWrite);
  }

  /**
   * Note that a `durable` tool call is about to run. Written before the tool does
   * anything, so a resumed run that finds it knows the call had started. A run that was slow to
   * write it leaves what another one has noted, or cleared, since.
   *
   * @param also What else has to be on record before the tool does anything.
   * @throws NoeticError `ledger_write_failed` when any of it is not: the tool must not run, and the
   *   note is taken back, for it can have landed though storage said that it failed.
   */
  async arm(
    executionId: string,
    {
      callId,
      argsHash,
      place,
      name,
      shown,
      beside,
      madeBy,
      code,
      tool,
    }: Pick<HeldRecord, 'callId' | 'argsHash' | 'place'> & {
      tool: string;
      /** The call of a model that it is, by the round that has it, or of an ACP agent, by its step. */
      madeBy?: {
        place: string;
        call: string;
        nth: number;
      };
      /** Where the code of its tool runs. */
      code?: string;
      name?: string;
      shown?: string;
      beside?: string[];
    },
    mayWrite: MayWrite,
    also?: () => Promise<void>,
  ): Promise<void> {
    const key = `${intentPrefix(executionId)}${callId}`;
    const nonce = crypto.randomUUID();
    let hadBegun = false;
    try {
      await changeStored(this.storage, key, IntentSchema, (known) => {
        hadBegun = known !== undefined && known.nonce !== nonce;
        return mayWrite()
          ? {
              argsHash,
              nonce,
              heldAs: callId,
              ...(place !== undefined && {
                place,
              }),
              madeBy,
              code,
              name,
              shown,
              beside,
            }
          : undefined;
      });
      await also?.();
    } catch (error) {
      // What an earlier run began is still not known to have ended.
      if (!hadBegun) {
        await clearStored(this.storage, key, {
          isOurs: (raw) => nonceOf(raw) === nonce && mayWrite(),
          ...(this.storage.swap && {
            leave: (raw) => this.leaveOwner(raw),
          }),
        }).catch(() => undefined);
      }
      throw notBegun(
        {
          executionId,
          path: place ?? callId,
          name: tool,
        },
        error,
      );
    }
  }

  /** Note that code is about to send an operation, or that it finished. */
  async noteSent(
    executionId: string,
    { callId, ...intent }: Required<Pick<Intent, 'argsHash' | 'sent'>> & Pick<HeldRecord, 'callId'>,
    mayWrite: MayWrite,
  ): Promise<void> {
    await changeStored(this.storage, `${intentPrefix(executionId)}${callId}`, IntentSchema, () =>
      mayWrite()
        ? {
            ...intent,
            nonce: crypto.randomUUID(),
            heldAs: callId,
          }
        : undefined,
    );
  }

  /** The operations that the code of an execution sent, by the key of each. */
  private async sentBy(executionId: string): Promise<Map<string, NonNullable<Intent['sent']>>> {
    const keys = await this.storage.list(intentPrefix(executionId));
    const sent = new Map<string, NonNullable<Intent['sent']>>();
    for (let at = 0; at < keys.length; at += READ_BATCH) {
      const found = await storageGetMany(this.storage, keys.slice(at, at + READ_BATCH));
      for (const [key, raw] of found) {
        const intent = IntentSchema.safeParse(raw).data;
        if (intent?.sent) {
          sent.set(key, intent.sent);
        }
      }
    }
    return sent;
  }

  /** Reads what the code of an execution sent `into` one place. */
  async loadSent(executionId: string, into: SentCalls): Promise<void> {
    for (const call of (await this.sentBy(executionId)).values()) {
      into.add(call);
    }
  }

  /** The run is over, and what its code sent with it. */
  async dropSent(executionId: string): Promise<void> {
    const keys = (await this.sentBy(executionId)).keys();
    await Promise.all(
      [
        ...keys,
      ].map((key) => this.storage.delete(key)),
    );
  }

  /** True when a call with these arguments was started and never finished. */
  async wasStarted(executionId: string, callId: string, argsHash: string): Promise<boolean> {
    return (await this.startedAs(executionId, callId, argsHash)) !== undefined;
  }

  /** What is on record of a call with these arguments that was started and never finished. */
  async startedAs(
    executionId: string,
    callId: string,
    argsHash: string,
  ): Promise<Pick<Intent, 'madeBy'> | undefined> {
    const intentOf = async (id: string) => {
      const raw = await this.storage.get<unknown>(`${intentPrefix(executionId)}${id}`);
      return IntentSchema.safeParse(raw).data;
    };
    const own = await intentOf(callId);
    if (own?.argsHash === argsHash) {
      return own;
    }
    // An earlier release noted it under the call's own id, which may be another call's of this one.
    const oldId = callIdIn(callId);
    const old = oldId === undefined ? undefined : await intentOf(oldId);
    return old?.argsHash === argsHash && old.heldAs === undefined ? old : undefined;
  }

  /**
   * Whether the tool of the call in `held` had begun: it asked for the hold itself, or was started
   * after its approval.
   */
  async hasBegun(executionId: string, held: HeldRecord): Promise<boolean> {
    return (
      held.reason !== 'approval' ||
      held.askedInBody === true ||
      (await this.wasStarted(executionId, held.callId, held.argsHash))
    );
  }

  /**
   * The call finished and its result is on record. A later call of the run can have its id: only
   * the intent that is read goes, and only while `mayWrite` says the run is still this harness's.
   */
  async disarm(executionId: string, callId: string, mayWrite: MayWrite): Promise<void> {
    await clearStored(this.storage, `${intentPrefix(executionId)}${callId}`, {
      isOurs: ofFirstRead(() => mayWrite()),
      ...(this.storage.swap && {
        leave: (raw) => this.leaveOwner(raw),
      }),
    });
  }

  /**
   * The call was settled and its result recorded, or it is being dropped: drop its
   * record. `by` says why, for a call this process announced; without it the record
   * says: answered, overdue, or else cancelled. A denied approval stops being held but
   * leaves its denial behind (`prior`), and one that is `skipped` that it was (`closed`). A call
   * with an answer is not `skipped`: it stays, and this resolves false. Given a record, it closes
   * that question and no other.
   */
  close(
    executionId: string,
    call: HeldQuestion,
    by?: HeldCallSettled['by'],
    mayWrite: MayWrite = always,
  ): Promise<boolean> {
    const callId = typeof call === 'string' ? call : call.callId;
    // In line with this process's other changes to the call: its settlement is
    // read from the record it deletes, and no renaming writes it back.
    return this.exclusive(executionId, callId, async () => {
      const key = watchKey(executionId, callId);
      this.closing.add(key);
      try {
        if (typeof call !== 'string') {
          const { raw } = await this.read(`${heldPrefix(executionId)}${callId}`);
          if (nonceOf(raw) !== call.nonce) {
            return true;
          }
        }
        return await this.closeOne(executionId, callId, by, mayWrite);
      } finally {
        this.closing.delete(key);
      }
    });
  }

  /** What replaces `record` as its call ends, so that nobody answers it any more, if anything. */
  private ended(record: HeldRecord, by: HeldCallSettled['by'] | undefined): HeldRecord | undefined {
    if (by === undefined && isDenied(record)) {
      return {
        ...record,
        spent: true,
      };
    }
    // An answer never changes.
    return record.resolution
      ? undefined
      : {
          ...record,
          closed: true,
        };
  }

  /** Put the answer to `record`, if no run has taken it, on the turn's record. */
  private async noteUntaken(executionId: string, record: HeldRecord | undefined): Promise<void> {
    if (record && isNews(record)) {
      await this.recordTaking(executionId, [
        record.answerId,
      ]);
    }
  }

  private async closeOne(
    executionId: string,
    callId: string,
    by: HeldCallSettled['by'] | undefined,
    mayWrite: MayWrite,
  ): Promise<boolean> {
    const key = watchKey(executionId, callId);
    const watched = this.watches.has(key);
    const storageKey = `${heldPrefix(executionId)}${callId}`;
    const { record } = await this.read(storageKey);
    if (!mayWrite()) {
      return true;
    }
    await this.dropTakenOver(executionId, record, mayWrite);
    let last = record;
    await this.changeOne(executionId, callId, (current) => {
      if (!record || !sameQuestion(record, current)) {
        return undefined;
      }
      // An answer that another process gave meanwhile is what settled the call.
      last = current;
      return this.ended(current, by);
    });
    const settledBy = watched && by === undefined ? settledByOf(last) : by;
    const left = await this.read(storageKey);
    if (!mayWrite()) {
      return true;
    }
    if (by === 'skipped' && left.record?.resolution) {
      return false;
    }
    // A denial stays, and so do a call that was skipped, and a question that another process put in
    // its place.
    const isReplaced = record && left.record && !sameQuestion(record, left.record);
    if (!isReplaced) {
      await this.noteUntaken(executionId, left.record);
    }
    if (!isReplaced && !staysOnRecord(left, by)) {
      // Not one asked since: a later call of the run can have this one's id.
      const nonce = nonceOf(left.raw);
      await clearStored(this.storage, storageKey, {
        isOurs: (raw) => nonceOf(raw) === nonce,
        leave: (raw) => this.leaveHeld(raw),
      });
    }
    if (settledBy !== undefined) {
      this.settleWatch(key, settledBy);
    }
    return true;
  }

  /**
   * Note that this process announced `held`. Resolves the signal a handler waits on,
   * or `undefined` when the same question is already being watched here. A different
   * question under the same id replaces the old one: a call held for a new reason
   * moved on because the old question was answered; one held for other arguments
   * voided it.
   */
  watch(
    executionId: string,
    held: HeldCall,
    emit: (settled: HeldCallSettled) => void,
  ): AbortSignal | undefined {
    const key = watchKey(executionId, held.callId);
    const existing = this.watches.get(key);
    if (existing && isSameShown(existing.held, held)) {
      return undefined;
    }
    if (existing) {
      const { reason, argsHash } = existing.held;
      const isVoid = reason === held.reason && argsHash !== held.argsHash;
      this.settleWatch(key, isVoid ? 'cancelled' : 'answer');
    }
    const controller = new AbortController();
    this.watches.set(key, {
      executionId,
      held,
      controller,
      emit,
    });
    this.armSweep();
    return controller.signal;
  }

  /**
   * On shared storage another harness may answer, skip or drop a call this process
   * announced, and finish its turn, so nothing here would ever close it. Watched
   * calls are read again every so often while any are watched.
   */
  private armSweep(): void {
    if (!this.shared || this.sweeper !== undefined) {
      return;
    }
    const sweeper = setInterval(() => {
      void this.sweep().catch(() => undefined);
    }, HELD_POLL_MS);
    if (typeof sweeper === 'object' && 'unref' in sweeper) {
      sweeper.unref();
    }
    this.sweeper = sweeper;
  }

  private stopSweep(): void {
    clearInterval(this.sweeper);
    this.sweeper = undefined;
  }

  /** Settle every watched call whose record says it is no longer the question shown. */
  async sweep(): Promise<void> {
    for (const [key, watch] of [
      ...this.watches,
    ]) {
      const isShown =
        watch.held.reason === 'path'
          ? await this.paths.isHeld(watch.executionId, watch.held)
          : stillShown(await this.load(watch.executionId, watch.held.callId), watch.held);
      if (this.watches.get(key) !== watch || this.closing.has(key)) {
        continue;
      }
      // Settled by another harness, which cannot say how: reported as answered.
      if (!isShown) {
        this.settleWatch(key, 'answer');
      }
    }
  }

  /** The harness is closing: every handler still waiting is let go, with no event. */
  releaseWatches(): void {
    this.stopSweep();
    for (const [key, watch] of [
      ...this.watches,
    ]) {
      this.watches.delete(key);
      watch.controller.abort(settledOf(watch.held, 'cancelled'));
    }
  }

  /** Another harness's answer to a call this one announced was seen here. */
  noteAnswered(executionId: string, callId: string): void {
    this.settleWatch(watchKey(executionId, callId), 'answer');
  }

  private settleWatch(key: string, by: HeldCallSettled['by']): void {
    const watch = this.watches.get(key);
    if (!watch) {
      return;
    }
    this.watches.delete(key);
    if (this.watches.size === 0) {
      this.stopSweep();
    }
    const settled = settledOf(watch.held, by);
    try {
      watch.emit(settled);
    } finally {
      watch.controller.abort(settled);
    }
  }

  /**
   * Answer a held call. The first answer wins: the same answer again is a no-op, a
   * different one is refused. So is one that names another question by `questionId`, and one that
   * names none and repeats what an earlier question under the id was answered (`isCopy`).
   *
   * @throws NoeticError `hold_refused` when the call is not held, `argsHash` names a
   *   different call, the answer is the wrong kind for the hold, or another answer
   *   already landed.
   *
   * Resolves the accepted answer, unless an earlier release stored it, without a name.
   */
  resolve(
    executionId: string,
    answer: {
      callId: string;
      questionId?: string;
      argsHash?: string;
      resolution: HeldResolution;
      private?: boolean;
    },
  ): Promise<AcceptedDecision | undefined> {
    // One change at a time per call. Storage with `swap` settles a race between
    // processes; without it nothing else stops two writes here from both landing.
    return this.exclusive(executionId, answer.callId, () => this.resolveOne(executionId, answer));
  }

  /** Run `change` after every earlier change to the same call in this process. */
  private exclusive<T>(executionId: string, callId: string, change: () => Promise<T>): Promise<T> {
    return this.answering.run(watchKey(executionId, callId), change);
  }

  private async resolveOne(
    executionId: string,
    answer: {
      callId: string;
      questionId?: string;
      argsHash?: string;
      resolution: HeldResolution;
      private?: boolean;
    },
  ): Promise<AcceptedDecision | undefined> {
    const { callId } = answer;
    const resolution = toResolutionRecord(answer.resolution);
    const key = `${heldPrefix(executionId)}${callId}`;
    // The question this answer is for: only another host's renaming of it may
    // change under the answer, never the question itself.
    let question: HeldRecord | undefined;
    const answerId = crypto.randomUUID();
    for (let attempt = 0; ; attempt += 1) {
      const { raw, record } = await this.read(key);
      if (!record) {
        return await this.resolvePath(executionId, callId, {
          decision: resolution,
          // Each failure of a path has a hash of its own, which is what names it.
          argsHash: answer.argsHash ?? answer.questionId,
        });
      }
      if (question && !sameQuestion(question, record)) {
        throw refused(callId, 'the call was replaced while it was being answered');
      }
      const problem = whyNotMeant(record, answer) ?? whyRefused(record, resolution);
      if (problem) {
        throw refused(callId, problem);
      }
      if (record.resolution) {
        if (sameResolution(record.resolution, resolution)) {
          // The write that stored it may have failed for whoever made it: nobody was told then.
          this.settleWatch(watchKey(executionId, callId), 'answer');
          this.notify(executionId);
          return record.answerId === undefined
            ? undefined
            : {
                of: record.answerId,
                isAgain: true,
              };
        }
        throw refused(callId, 'the call was already answered differently');
      }
      if (isCopy(record, answer, resolution)) {
        throw refused(callId, MAYBE_A_COPY);
      }
      if (attempt > RESCOPE_ATTEMPTS) {
        throw refused(callId, 'the call kept changing while it was being answered; try again');
      }
      question = record;
      const next: HeldRecord = {
        ...record,
        resolution,
        answerId,
      };
      if (!this.storage.swap) {
        await this.storage.set(key, next);
        break;
      }
      // With compare-and-set, two answers racing from two processes cannot both land.
      if (await this.storage.swap(key, raw, next)) {
        break;
      }
    }
    this.settleWatch(watchKey(executionId, callId), 'answer');
    this.notify(executionId);
    return {
      of: answerId,
      isAgain: false,
    };
  }

  /** The answer names no held call: it is for a path of an open graph, or for nothing. */
  private async resolvePath(
    executionId: string,
    name: string,
    answer: Parameters<PathRecords['decide']>[2],
  ): Promise<AcceptedDecision | undefined> {
    const result = await this.paths.decide(executionId, name, answer, {
      isLive: (record) => this.graphs.isLivePath(executionId, record),
      liveList: () => this.livePaths(executionId),
    });
    if (!result) {
      throw refused(name, await this.whyNotHeld(executionId, name));
    }
    if ('refused' in result) {
      throw refused(name, result.refused);
    }
    this.noteAnswered(executionId, result.callId);
    this.notify(executionId);
    const { of, isAgain } = result;
    return of === undefined
      ? undefined
      : {
          of,
          isAgain,
        };
  }

  /** Never takes a call's own id for that of its hold: another call may have it, now or later. */
  private async whyNotHeld(executionId: string, name: string): Promise<string> {
    const open = (await this.list(executionId)).filter(
      ({ callId, resolution }) => callId.startsWith(`${name}${PLACE_MARK}`) && !resolution,
    );
    return open.length === 0
      ? 'no call with this id is held'
      : `calls that run side by side can share an id; name the held call by its own: ${open
          .map(({ callId }) => `'${callId}'`)
          .join(', ')}`;
  }

  /** True when other processes may share this storage, and so may answer a call. */
  get shared(): boolean {
    return this.storage.swap !== undefined;
  }

  /**
   * Start listening for a change to the execution's held calls. Listening begins
   * when this returns, so an answer that lands while the caller is still reading
   * the records is not missed. `changed` resolves on the first change or when
   * `signal` aborts; call `stop` when done either way.
   */
  listen(
    executionId: string,
    signal: AbortSignal,
  ): {
    changed: Promise<void>;
    stop: () => void;
  } {
    const waiters = this.waiters.get(executionId) ?? new Set<() => void>();
    this.waiters.set(executionId, waiters);
    let wake: () => void = () => {};
    const changed = new Promise<void>((resolve) => {
      wake = resolve;
    });
    const stop = (): void => {
      waiters.delete(wake);
      if (waiters.size === 0 && this.waiters.get(executionId) === waiters) {
        this.waiters.delete(executionId);
      }
      signal.removeEventListener('abort', wake);
    };
    waiters.add(wake);
    signal.addEventListener('abort', wake, {
      once: true,
    });
    if (signal.aborted) {
      wake();
    }
    return {
      changed,
      stop,
    };
  }

  /** Wake whoever in this process waits on the execution's held calls. */
  notify(executionId: string): void {
    for (const wake of [
      ...(this.waiters.get(executionId) ?? []),
    ]) {
      wake();
    }
  }
}

const stores = new WeakMap<object, HeldCalls>();

/** @internal The held calls of `harness`, over its storage and clock. */
export function heldCallsOf(harness: HoldHost): HeldCalls {
  const real = realHarnessOf(harness);
  const existing = stores.get(real);
  if (existing) {
    return existing;
  }
  const created = new HeldCalls(
    real.config.storage ?? createInMemoryStorage(),
    () => real.config.now?.() ?? Date.now(),
  );
  stores.set(real, created);
  return created;
}

/** What follows a call's own id in the id of a hold that names the place of its step too. */
const PLACE_MARK = '@';

/**
 * @internal
 * What a call is held under that the model step at `path` made, when other steps may run at the
 * same time: their models can give calls the same id. Hashed, as storage can limit a key's length.
 */
export function holdIdAt(path: string, callId: string): string {
  return `${callId}${PLACE_MARK}${hashStepInput(path)}`;
}

/**
 * @internal
 * What a call is known by that another session of the step's agent made, such as a subagent's: the
 * sessions can give calls the same id. Unlike `holdIdAt`, it never takes over a record of the own id.
 */
export function callIdInSession(sessionId: string, callId: string): string {
  return `${callId}${PLACE_MARK}session:${hashStepInput(sessionId)}`;
}

/**
 * @internal
 * The tool that a step's model or agent called is done, and its result on record if `isStored`:
 * what its code asked a person itself goes (`dropApprovalsOf`).
 */
export async function dropApprovalsOfCall(
  place: HoldPlace,
  {
    callId,
    round,
    isStored,
  }: {
    callId: string;
    round?: number;
    isStored: boolean;
  },
): Promise<void> {
  const { ctx } = place;
  if (ctx instanceof ContextImpl) {
    const path = ctx.currentPath() + callPlace(round) + ctx.callSegment(callId);
    const mayRunAgain = !isStored && ctx.ledger !== undefined;
    await dropApprovalsOf(place, path, mayRunAgain ? () => true : undefined);
  }
}

/** @internal What a call made on `ctx` is held under: its own id, where nothing runs beside it. */
export function holdIdOf(ctx: Context | undefined, callId: string): string {
  return ctx instanceof ContextImpl && ctx.mayOverlap
    ? holdIdAt(ctx.currentPath(), callId)
    : callId;
}

/** @internal What the questions about the call in `held` go under: where an earlier run asked them, if it did. */
export async function questionIdOf(
  ctx: Context,
  { callId, argsHash }: Pick<HeldRecord, 'callId' | 'argsHash'>,
): Promise<string> {
  const ledger = ctx instanceof ContextImpl ? ctx.ledger : undefined;
  if (!ledger?.mayHavePending) {
    return callId;
  }
  const { record } = await heldCallsOf(ctx.harness).prior(heldScopeOf(ctx), callId, () => false);
  const place = record
    ? undefined
    : ledger.actions.waitingFor({
        place: callId,
        calls: [
          argsHash,
        ],
      });
  ledger.actions.stand({
    place: place ?? callId,
    call: argsHash,
  });
  return place ?? callId;
}

/** @internal Note that the run in `ctx` came to the calls held under `holdIds`. */
export function noteReached(ctx: Context, holdIds: ReadonlyArray<string>): void {
  const root = liveRootOf(ctx);
  if (root instanceof ContextImpl) {
    root.noteHolds(ctx, holdIds);
  }
}

/**
 * @internal
 * Note that the run in `ctx` goes on with the answer in `held`, if none had before. One to a question
 * of its own says nothing of the answers that earlier runs left.
 */
export function noteAnswered(ctx: Context, { callId, place, spot, usedAt }: HeldRecord): void {
  const root = liveRootOf(ctx);
  if (root instanceof ContextImpl && usedAt === undefined && !root.openedHolds.has(callId)) {
    root.answeredAt.push({
      place,
      spot,
    });
  }
}

/**
 * @internal
 * Note that code asked for the approval held under `holdId` itself, at the place of `ctx`. The
 * signal it gives aborts once that code is done (`dropApprovalsOf`).
 */
export function noteOwnApproval(ctx: Context, holdId: string): AbortSignal | undefined {
  const root = liveRootOf(ctx);
  if (!(root instanceof ContextImpl && ctx instanceof ContextImpl)) {
    return undefined;
  }
  const asked = root.ownApprovals.get(holdId) ?? {
    place: ctx.currentPath(),
    done: new AbortController(),
  };
  root.ownApprovals.set(holdId, asked);
  return asked.done.signal;
}

/**
 * @internal
 * The step, tool call or approver at `path` is over, so what its code asked a person itself is
 * withdrawn. The answers go too, but for those to `keep`, as that code can run again.
 */
export async function dropApprovalsOf(
  { harness, ctx }: HoldPlace,
  path: string,
  keep?: (answered: HeldRecord) => boolean,
): Promise<void> {
  const root = liveRootOf(ctx);
  // What a try that is over still ends has the place of the next one, whose questions stand.
  if (!(root instanceof ContextImpl && ctx instanceof ContextImpl) || ctx.isLeftBehind) {
    return;
  }
  for (const [holdId, { place, done }] of [
    ...root.ownApprovals,
  ]) {
    if (!isBeneath(place, path)) {
      continue;
    }
    root.ownApprovals.delete(holdId);
    done.abort();
    const held = keep && (await heldCallsOf(harness).load(heldScopeOf(ctx), holdId));
    if (held && (held.resolution || hasLapsed(held)) && keep(held)) {
      root.ownApprovals.set(holdId, {
        place,
        done: new AbortController(),
      });
      continue;
    }
    await closeHeld(
      {
        harness,
        ctx,
      },
      holdId,
      'cancelled',
    );
  }
}

/** The call's own id in the hold id that `holdIdAt` made of it; undefined for any other. */
function callIdIn(holdId: string): string | undefined {
  return /^([\s\S]*)@\w{1,12}$/.exec(holdId)?.[1];
}

const claimed = new WeakMap<Context, Map<string, AbortController>>();

/** What each live run asked, or was about to: under which ids, and with which arguments. */
const askedHere = new WeakMap<Context, Set<string>>();
const askedAs = ({ callId, argsHash }: Pick<HeldRecord, 'callId' | 'argsHash'>): string =>
  `${callId} ${argsHash}`;

/**
 * @internal
 * What a call of the live run in `ctx` asks under: `holdId`, or an id made from it while another
 * call asks under that one. There is one record for an id: one question would take the other's
 * place, and one answer stand for both calls. Calls that ask the very same at once are
 * interchangeable, so a run that comes back need not tell them apart. `release` it afterwards; a
 * call that a failed attempt left hanging gives it up when that attempt ends.
 */
export function claimHoldId(
  ctx: Context,
  holdId: string,
  argsHash = '',
): {
  heldAs: string;
  release: () => void;
} {
  const root = liveRootOf(ctx);
  const taken = claimed.get(root) ?? new Map<string, AbortController>();
  claimed.set(root, taken);
  let heldAs = holdId;
  for (let n = 1; taken.has(heldAs); n += 1) {
    heldAs = holdIdAt(`${holdId} ${n}`, holdId);
  }
  askedHere.set(
    root,
    (askedHere.get(root) ?? new Set()).add(
      askedAs({
        callId: heldAs,
        argsHash,
      }),
    ),
  );
  const claim = new AbortController();
  const release = (): void => {
    claim.abort();
    if (taken.get(heldAs) === claim) {
      taken.delete(heldAs);
    }
  };
  taken.set(heldAs, claim);
  for (const attempt of ctx instanceof ContextImpl ? ctx.attemptSignals() : []) {
    attempt.addEventListener('abort', release, {
      once: true,
      signal: claim.signal,
    });
  }
  return {
    heldAs,
    release,
  };
}

/** @internal The execution a context's held calls are kept under: its root. */
export function heldScopeOf(ctx: Context): string {
  return rootIdOf(ctx);
}

const runOver = (): NoeticErrorImpl =>
  new NoeticErrorImpl({
    kind: 'cancelled',
    reason: LEFT_BEHIND,
  });

/** @internal @throws NoeticError `cancelled` for what an attempt or a run left behind: no answer is for it. */
export function refuseLeftBehind(ctx: Context): void {
  if (ctx instanceof ContextImpl) {
    ctx.assertNotLeft();
  }
}

/** The same when its turn goes on elsewhere, before a question or a note was on record: none will be. */
function refuseUnasked(ctx: Context): void {
  refuseLeftBehind(ctx);
  if (!mayWriteHolds(ctx)) {
    throw runOver();
  }
}

const textIn = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

/**
 * @internal
 * Wait until something about these held calls may have changed: an answer arrived,
 * or a hold's deadline passed. While it waits the step is only waiting, so the
 * turn may park (spec 23 § Parked turns).
 *
 * @throws NoeticError `cancelled` when the context is aborted, which is also how a
 *   parked turn leaves here.
 */
export async function waitOnHeldCalls(opts: {
  harness: HoldHost;
  ctx: Context;
  callIds: ReadonlyArray<string>;
  /** Ends the wait as well as the context's own abort does. */
  signal?: AbortSignal;
  /** False when the turn must stay live while it waits. Default true. */
  park?: boolean;
  /** Whether there is something new to look at since the caller last looked: no wait then. */
  hasNews?: () => boolean;
}): Promise<void> {
  const { ctx } = opts;
  const holds = heldCallsOf(opts.harness);
  const executionId = heldScopeOf(ctx);
  const impl = ctx instanceof ContextImpl ? ctx : undefined;
  const signals = [
    impl?.abortSignal,
    opts.signal,
    ...(impl?.attemptSignals() ?? []),
  ].filter((given) => given !== undefined);
  const signal =
    signals.length === 0
      ? new AbortController().signal
      : signals.length === 1 && signals[0]
        ? signals[0]
        : AbortSignal.any(signals);
  // Listen before reading: an answer that lands in between must still wake this.
  const listening = holds.listen(executionId, signal);
  let stopWaiting: (() => void) | undefined;
  let stopActiveWaiter: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (opts.hasNews?.()) {
      return;
    }
    // Nobody can answer the calls of a turn that another host aborted, so nothing else ends it.
    await checkNotAborted(opts.harness, ctx);
    let earliest = Number.POSITIVE_INFINITY;
    for (const callId of opts.callIds) {
      const record = await holds.load(executionId, callId);
      if (signal.aborted) {
        // Whoever waits has looked at what is there, and an answer to other arguments ends no wait.
        break;
      }
      if (!record || record.resolution) {
        return record ? undefined : refuseUnasked(ctx);
      }
      if (record.dueAt !== undefined && record.onDue !== 'keep') {
        earliest = Math.min(earliest, record.dueAt);
      }
    }
    const untilDue = earliest - holds.now();
    if (untilDue <= 0) {
      return;
    }
    stopWaiting =
      opts.park === false
        ? undefined
        : impl?.ledger?.parking.wait(impl.currentDispatch()?.path, earliest, {
            isForPerson: true,
          });
    stopActiveWaiter = holds.enterActiveWaiter(ctx.threadId);
    // Another process answering cannot wake this one, so shared storage is read again
    // every so often. A deadline wakes it too.
    const wakeIn = Math.min(untilDue, holds.shared ? HELD_POLL_MS : Number.POSITIVE_INFINITY);
    await Promise.race([
      listening.changed,
      new Promise<void>((resolve) => {
        if (Number.isFinite(wakeIn)) {
          // The caller waits again when this ends before the deadline.
          timer = setTimeout(resolve, Math.min(Math.max(0, wakeIn), MAX_TIMER_MS));
        }
      }),
    ]);
  } finally {
    clearTimeout(timer);
    stopActiveWaiter?.();
    stopWaiting?.();
    listening.stop();
  }
  if (signal.aborted) {
    throw cancelledIn(ctx, opts.signal);
  }
}

/** @internal What a call that waits in `ctx` throws when the context is aborted. */
export function cancelledIn(ctx: Context, signal?: AbortSignal): NoeticErrorImpl {
  return new NoeticErrorImpl({
    kind: 'cancelled',
    reason: ctx.abortReason ?? textIn(signal?.reason) ?? LEFT_BEHIND,
  });
}

/**
 * @internal
 * Keeps the turn of `ctx` from parking, whatever its steps wait for, until the returned function
 * is called.
 */
export function keepFromParking(ctx: Context): () => void {
  const lane = ctx instanceof ContextImpl ? ctx : undefined;
  return lane?.ledger?.parking.enter(undefined, lane.currentPath()) ?? (() => undefined);
}

/**
 * @internal
 * False once the context's execution writes under a lease it no longer holds: a
 * harness that was replaced must not open, close or disarm the new holder's calls
 * (spec 23 § One writer per turn). An answer (`resolve`) is not a turn's write and
 * is not fenced; it is a compare-and-set any harness may make.
 *
 * `found` is the record that is there: one that a later holder of the lease has opened is no longer
 * this run's, also when its clock says that it still has the lease.
 */
export function mayWriteHolds(ctx: Context, found?: Parameters<MayWrite>[0]): boolean {
  let node: Context = ctx;
  while (node.parent) {
    node = node.parent;
  }
  for (const candidate of [
    ctx,
    node,
  ]) {
    if (candidate instanceof ContextImpl && candidate.ledger) {
      const { isHeld, writerTerm = Number.POSITIVE_INFINITY } = candidate.ledger;
      const fencedTerm = Math.max(
        found?.term ?? 0,
        found?.bornTerm ?? 0,
        found?.compactedTerm ?? 0,
      );
      return isHeld && fencedTerm <= writerTerm;
    }
  }
  return true;
}

/** @internal Where a run holds its calls: the harness that keeps them, and the run's context. */
export interface HoldPlace {
  readonly harness: HoldHost;
  readonly ctx: Context;
}

/**
 * @internal
 * `HeldCalls.open` for the run in `ctx`. One that was replaced writes nothing: the call still
 * reads as held, and its turn is about to stop.
 */
export async function openHeld(
  { harness, ctx }: HoldPlace,
  record: HeldRecord,
): Promise<HeldRecord> {
  refuseLeftBehind(ctx);
  if (!mayWriteHolds(ctx)) {
    return record;
  }
  const threadId = harness.heldThreadOf?.(ctx);
  const executionId = heldScopeOf(ctx);
  return onRecord(ctx, record, () =>
    heldCallsOf(harness).open(
      executionId,
      {
        ...record,
        ...(threadId !== undefined && {
          threadId,
        }),
      },
      () => mayWriteHolds(ctx),
    ),
  );
}

/** @internal `ask`, whose question or answer storage can refuse. The step has not failed then. */
export async function onRecord<T>(
  ctx: Context,
  { place, callId }: Pick<HeldRecord, 'place' | 'callId'>,
  ask: () => Promise<T>,
): Promise<T> {
  try {
    return await ask();
  } catch (error) {
    throw ledgerWriteFailed(heldScopeOf(ctx), place ?? callId, error);
  }
}

/**
 * @internal
 * `openHeld` for a question that a run may come back to: see `HeldCalls.askedAgain`.
 */
export async function askHeld(place: HoldPlace, question: HeldRecord): Promise<HeldRecord> {
  const { harness, ctx } = place;
  refuseLeftBehind(ctx);
  const root = liveRootOf(ctx);
  noteReached(ctx, [
    question.callId,
  ]);
  if (!(ctx instanceof ContextImpl && root instanceof ContextImpl && ctx.ledger)) {
    return openHeld(place, question);
  }
  // One whose run stopped reads as held, as `openHeld` has it: what waits for it ends then.
  if (ctx.aborted || !mayWriteHolds(ctx)) {
    return question;
  }
  const { ledger } = ctx;
  const asked = await onRecord(ctx, question, () =>
    heldCallsOf(harness).askedAgain(heldScopeOf(ctx), question, {
      isUsed: ({ callId, place: at }) =>
        root.reachedHolds.has(callId) || (at !== undefined && ledger.isOver(at)),
      wasAsked: (record) => askedHere.get(root)?.has(askedAs(record)) === true,
      mayWrite: () => mayWriteHolds(ctx),
      hasMovedOn: root.answeredAt.some(
        ({ place: at, spot }) => spot === question.spot && at !== question.place,
      ),
      opened: root.openedHolds,
      warned: root.warnedAsks,
    }),
  );
  return openHeld(place, asked);
}

/**
 * @internal
 * The run in `ctx` goes on with its execution (`HeldCalls.acknowledge`), and withdraws what is still
 * asked by code that is done, as its host died over that. What other code asked itself is noted, as
 * that code may do without it this time (`dropApprovalsOf`).
 */
export async function takeUpAnswers(holds: HeldCalls, ctx: Context): Promise<void> {
  const executionId = heldScopeOf(ctx);
  const mayWrite = (): boolean => mayWriteHolds(ctx);
  const records = await holds.acknowledge(executionId, mayWrite);
  if (!(ctx instanceof ContextImpl)) {
    return;
  }
  const { ledger } = ctx;
  for (const { callId, place = '', resolution } of records) {
    if (!APPROVAL_PLACE.test(place)) {
      continue;
    }
    if (!ledger?.isOver(place)) {
      ctx.ownApprovals.set(callId, {
        place,
        done: new AbortController(),
      });
    } else if (!resolution && mayWrite()) {
      await holds.close(executionId, callId, 'cancelled', mayWrite);
    }
  }
}

/**
 * @internal
 * The run in `ctx` parks. The answers that it had and did not come to are noted, for the count of
 * `askedAgain`.
 */
export async function noteMissedAnswers({ harness, ctx }: HoldPlace): Promise<void> {
  const root = liveRootOf(ctx);
  if (!(root instanceof ContextImpl)) {
    return;
  }
  await heldCallsOf(harness).noteMissed(heldScopeOf(ctx), root.reachedHolds, () =>
    mayWriteHolds(ctx),
  );
}

/** @internal The code of `ctx` goes on with the answer held under `callId`, if any, which is kept. */
export async function takeAnswer({ harness, ctx }: HoldPlace, callId: string): Promise<void> {
  const holds = heldCallsOf(harness);
  const answered = await holds.load(heldScopeOf(ctx), callId);
  if (answered?.resolution && mayWriteHolds(ctx)) {
    await holds.use(heldScopeOf(ctx), answered, {
      usedAt: answered.place ?? (ctx instanceof ContextImpl ? ctx.currentPath() : ''),
      mayWrite: () => mayWriteHolds(ctx),
    });
  }
}

/** @internal `HeldCalls.close` for the run in `ctx`. One that was replaced writes nothing. */
export async function closeHeld(
  { harness, ctx }: HoldPlace,
  call: HeldQuestion,
  by?: HeldCallSettled['by'],
): Promise<boolean> {
  return mayWriteHolds(ctx)
    ? heldCallsOf(harness).close(heldScopeOf(ctx), call, by, () => mayWriteHolds(ctx))
    : true;
}

/** A run that stopped puts no question on record, which is not one that nobody answered in time. */
function refuseStopped(ctx: Context, asked: HeldRecord | undefined): void {
  if (asked) {
    refuseLeftBehind(ctx);
    return;
  }
  refuseUnasked(ctx);
  assertRunning(ctx);
}

/** @internal How a call held by `holdAndWait` ended. */
export interface HeldAnswer {
  /** The answer, or undefined when the hold's deadline passed with none. */
  resolution: HeldRecord['resolution'];
}

/**
 * @internal
 * Hold a call from a caller with no model round to come back to (a step), and wait
 * for its answer. While it waits the step is only waiting, so the turn may park; a
 * resumed step calls this again and finds the same record, and its answer.
 *
 * @throws NoeticError `cancelled` when the context is aborted while it waits.
 */
export async function holdAndWait(opts: {
  harness: HoldHost;
  ctx: Context;
  record: HeldRecord;
  /** False when something outside the run waits on the answer: the turn stays live. Default true. */
  park?: boolean;
  /**
   * Keep an answered record instead of dropping it, until the caller closes it:
   * for an asker that may be asked the same question again after its answer
   * was taken but before it reached whoever asked.
   */
  keepAnswer?: boolean;
  /** With `keepAnswer`: where the answer is used, for `HeldRecord.usedAt`. */
  usedAt?: string;
  /** Ends the wait too, as an abort of the context does. */
  signal?: AbortSignal;
  opened?(): Promise<void>;
  announce?: boolean;
  /** The question stays on record, and without an answer there this is thrown: nobody is waited for. */
  unanswered?(): Error;
}): Promise<HeldAnswer> {
  const holds = heldCallsOf(opts.harness);
  const executionId = heldScopeOf(opts.ctx);
  const { callId } = opts.record;
  // An asker that keeps its answers, or keeps the turn from parking, looks after them itself.
  const open =
    (opts.keepAnswer && opts.usedAt === undefined) || opts.park === false ? openHeld : askHeld;
  const opened = await open(opts, {
    ...placeIn(opts.ctx),
    ...opts.record,
  });
  await opts.opened?.();
  if (opts.announce !== false && opened.resolution === undefined) {
    announcerOf(opts.harness, opts.ctx)(toHeldCall(opened));
  }
  for (;;) {
    const { record: current } = await holds.prior(executionId, callId, () =>
      mayWriteHolds(opts.ctx),
    );
    refuseStopped(opts.ctx, current);
    const settled = current?.resolution !== undefined;
    if (current && settled && opts.keepAnswer) {
      if (opts.usedAt !== undefined) {
        await holds.use(executionId, current, {
          usedAt: opts.usedAt,
          mayWrite: () => mayWriteHolds(opts.ctx),
        });
      } else if (mayWriteHolds(opts.ctx)) {
        await holds.take(executionId, current);
      }
      return {
        resolution: current.resolution,
      };
    }
    if (!current || settled || hasLapsed(current)) {
      await closeHeld(opts, callId);
      return {
        resolution: current?.resolution,
      };
    }
    if (opts.unanswered) {
      throw opts.unanswered();
    }
    await waitOnHeldCalls({
      harness: opts.harness,
      ctx: opts.ctx,
      callIds: [
        callId,
      ],
      signal: opts.signal,
      park: opts.park,
    });
  }
}

/**
 * @internal Asked right before a tool runs, however long its call was held (`runToolWithCassette`):
 * once an `abort()` has resolved, on any host, no tool of the turn starts any more. Nor does one of
 * a run that this host stopped: when that parked or was cut, the run that goes on starts it. An
 * `interrupt` refuses none that was approved before it: that would lose what the calls beside it gave.
 */
export async function checkNotAborted(harness: HoldHost, ctx: Context): Promise<void> {
  await harness.checkNotAborted?.(ctx);
  refuseGivenUp(ctx);
}

/** @internal @throws NoeticError `cancelled` when the run in `ctx` stopped, but for an `interrupt`. */
export function refuseGivenUp(ctx: Context): void {
  if (ctx.abortReason !== INTERRUPT_REASON) {
    assertRunning(ctx);
  }
}

/**
 * @internal
 * Says on the stream that a call is held: `{name}:tool_call_held`, with the fields
 * `harness.pending()` returns, and puts it to the harness's `onHeld` handler.
 */
export function announcerOf(harness: HoldHost, ctx: Context): (held: HeldCall) => void {
  return (held) => {
    emitFrameworkEvent({
      broadcaster: getBroadcaster(ctx),
      agentName: harness.config.name,
      eventType: 'tool_call_held',
      data: {
        ...held,
      },
    });
    noticeHeld({
      harness,
      ctx,
      held,
    });
  };
}

/** Emits `{name}:tool_call_settled` on the context's stream. */
function settledAnnouncerOf(harness: HoldHost, ctx: Context): (settled: HeldCallSettled) => void {
  return (settled) => {
    emitFrameworkEvent({
      broadcaster: getBroadcaster(ctx),
      agentName: harness.config.name,
      eventType: 'tool_call_settled',
      data: {
        ...settled,
      },
    });
  };
}

/**
 * @internal
 * A call was announced held in this process (spec 08 § Held tool calls): watch it, so
 * `tool_call_settled` follows when it stops being held, and put it to the harness's
 * `onHeld` handler, once per question. Never waits on the handler.
 *
 * @param emit - How the settling is said, when not on `ctx`'s stream as is.
 */
export function noticeHeld(opts: {
  harness: HoldHost;
  ctx: Context;
  held: HeldCall;
  emit?: (settled: HeldCallSettled) => void;
}): void {
  const { harness, ctx, held } = opts;
  const executionId = heldScopeOf(ctx);
  const signal = heldCallsOf(harness).watch(
    executionId,
    held,
    opts.emit ?? settledAnnouncerOf(harness, ctx),
  );
  const handler = harness.config.onHeld;
  if (!signal || !handler) {
    return;
  }
  void askHandler({
    harness,
    handler,
    held,
    signal,
    executionId,
    threadId: harness.heldThreadOf?.(ctx),
  });
}

/** The waits before each further try at recording an answer that failed to record. */
const ANSWER_RETRY_MS = [
  250,
  1000,
];

interface AskOptions {
  harness: HoldHost;
  handler: HeldCallHandler;
  held: HeldCall;
  signal: AbortSignal;
  executionId: string;
  threadId: string | undefined;
}

/**
 * Put a held call to the host's handler and take its answer as a decision. A failure
 * leaves the call held and goes to `onHeldFailed`, whose `retry()` runs the failed
 * stage again.
 */
async function askHandler(opts: AskOptions): Promise<void> {
  let answer: HeldResolution | undefined;
  try {
    answer = await opts.handler(opts.held, contextOf(opts));
  } catch (e) {
    reportFailure(opts, {
      stage: 'handler',
      error: e,
      retry: () => void askHandler(opts),
    });
    return;
  }
  // Settled some other way first: there is nothing left to answer.
  if (answer === undefined || opts.signal.aborted) {
    return;
  }
  await recordAnswer(opts, answer);
}

/** Record `answer`, trying again after a failure that may pass; one that does not pass is reported. */
async function recordAnswer(opts: AskOptions, answer: HeldResolution): Promise<void> {
  const { harness, held, signal, executionId, threadId } = opts;
  const request: HeldAnswerRequest = {
    executionId,
    ...(threadId === undefined
      ? {}
      : {
          threadId,
        }),
    callId: held.callId,
    questionId: held.questionId,
    argsHash: held.argsHash,
    resolution: answer,
  };
  for (let tries = 0; ; tries++) {
    try {
      if (harness.answerHeld) {
        await harness.answerHeld(request);
      } else {
        await heldCallsOf(harness).resolve(executionId, request);
      }
      return;
    } catch (e) {
      if (signal.aborted) {
        return;
      }
      const wait = ANSWER_RETRY_MS[tries];
      if (wait === undefined) {
        reportFailure(opts, {
          stage: 'answer',
          error: e,
          retry: () => void recordAnswer(opts, answer),
        });
        return;
      }
      await sleep(wait, signal);
    }
  }
}

function reportFailure(opts: AskOptions, failure: HeldCallFailure): void {
  const { harness, held, signal } = opts;
  if (signal.aborted) {
    return;
  }
  const onFailed = harness.config.onHeldFailed;
  if (!onFailed) {
    return;
  }
  try {
    onFailed(held, failure, contextOf(opts));
  } catch {
    // A throwing onHeldFailed handler must not break the held call.
  }
}

function contextOf(opts: AskOptions): HeldCallContext {
  return {
    signal: opts.signal,
    executionId: opts.executionId,
    ...(opts.threadId === undefined
      ? {}
      : {
          threadId: opts.threadId,
        }),
  };
}

/** Wait `ms`, or less when `signal` aborts first. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, {
      once: true,
    });
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
  });
}

/** What settled a hold: an answer, or its deadline when nobody gave one. */
export function settledBy(
  record: Pick<HeldRecord, 'dueAt' | 'resolution'>,
): 'decision' | 'deadline' {
  return record.resolution === undefined && record.dueAt !== undefined ? 'deadline' : 'decision';
}

/** True once a hold with a `deny` deadline has run out. */
export function isOverdue(record: Pick<HeldRecord, 'dueAt' | 'onDue'>, now: number): boolean {
  return record.dueAt !== undefined && record.onDue !== 'keep' && record.dueAt <= now;
}

//#endregion

//#region Operations that code sent

/** An operation that code is about to send, at its place (`ContextImpl.placeOfAsk`). */
interface CallOfCode {
  readonly path: string;
  readonly ctx: Context;
  /** The name of the connection's tool. */
  readonly name: string;
  readonly args: unknown;
}

/** One whose code may have sent it before, with other arguments. */
interface ChangedCall extends CallOfCode {
  readonly connection: string;
  readonly op: string;
}

type SentCall = NonNullable<Intent['sent']>;

/** What code starts is named by its input. Without that: the same in every run of the code. */
const codeAndTool = (name: string, path: string): string =>
  `${name} ${path.replace(/:\w+#\d+(?=[/[]|$)/g, '')}`;

/**
 * The operations with a lasting effect that the code of an execution's steps and tools sent, and
 * which of them this run has not come to (spec 35 § Gates). Code that runs again can have made up
 * other arguments: then a call has no match, and can be one that was sent.
 */
class SentCalls {
  /** Set once what earlier runs sent is known here. */
  loaded: Promise<void> | undefined;
  private readonly calls = new Map<string, SentCall>();
  /** Those not come to as far as is known, by their tool and the code that sent them. */
  private readonly left = new Map<string, Set<SentCall>>();
  /** What each attempt came to: it is left again once that is over. */
  private readonly cameIn = new WeakMap<Attempt, Set<SentCall>>();

  /** Those of earlier runs, by place. */
  private earlier = new Set<string>();

  constructor(private readonly root: ContextImpl) {}

  async load(from: HeldCalls, executionId: string): Promise<void> {
    await from.loadSent(executionId, this);
    this.earlier = new Set(this.calls.keys());
  }

  has(path: string): boolean {
    return this.calls.has(path);
  }

  /** What a `continue` goes past: not what this run has come back to, if it had finished. */
  behind(): SentCall[] {
    const isBack = ({ place, isDone }: SentCall): boolean =>
      isDone === true &&
      this.earlier.has(place) &&
      placesIn(place).some((at) => this.root.cameTo.has(at));
    return [
      ...this.calls.values(),
    ].filter((sent) => holdsOthers(sent, this.root.ledger) && !isBack(sent));
  }

  add(sent: SentCall): void {
    this.delete(sent.place);
    this.calls.set(sent.place, sent);
    this.giveBack(sent);
  }

  delete(path: string): void {
    const sent = this.calls.get(path);
    if (sent) {
      this.calls.delete(path);
      const key = codeAndTool(sent.name, path);
      const bucket = this.left.get(key);
      if (bucket) {
        bucket.delete(sent);
        if (bucket.size === 0) {
          this.left.delete(key);
        }
      }
    }
  }

  /** Purges in-memory sent calls at or beneath `path` (e.g., dropped open-graph path). */
  forgetWithin(path: string): void {
    for (const place of [
      ...this.calls.keys(),
    ]) {
      if (place === path || isBeneath(place, path)) {
        this.delete(place);
      }
    }
    for (const place of [
      ...this.earlier,
    ]) {
      if (place === path || isBeneath(place, path)) {
        this.earlier.delete(place);
      }
    }
  }

  /** One that `call` can be: the same code sent it, and this run has not come to it. */
  leftFor({ name, path }: CallOfCode, ctx: ContextImpl): SentCall | undefined {
    const left = this.left.get(codeAndTool(name, path)) ?? new Set();
    for (const sent of left) {
      const by = placesIn(sent.place).flatMap((at) => this.root.cameTo.get(at) ?? []);
      const isCameTo = placesIn(sent.place).some((at) => {
        const during = this.root.cameTo.get(at);
        return during !== undefined && ctx.countsFor(during);
      });
      if (!isCameTo) {
        if (holdsOthers(sent, this.root.ledger)) {
          return sent;
        }
        // It never does again: a decision goes past it for good, as does its end.
        left.delete(sent);
        continue;
      }
      if (!by.some(({ signal }) => signal.aborted)) {
        left.delete(sent);
        this.noteCameIn(by, sent);
      }
    }
    return undefined;
  }

  private noteCameIn(by: ReadonlyArray<Attempt>, sent: SentCall): void {
    for (const attempt of by) {
      const known = this.cameIn.get(attempt);
      if (known) {
        known.add(sent);
        continue;
      }
      const calls = new Set([
        sent,
      ]);
      this.cameIn.set(attempt, calls);
      const giveBack = (): void => {
        for (const call of calls) {
          this.giveBack(call);
        }
      };
      attempt.signal.addEventListener('abort', giveBack, {
        once: true,
      });
    }
  }

  private giveBack(sent: SentCall): void {
    if (this.calls.get(sent.place) !== sent) {
      return;
    }
    const key = codeAndTool(sent.name, sent.place);
    this.left.set(key, (this.left.get(key) ?? new Set()).add(sent));
  }
}

const sentCallsOf = new WeakMap<Context, SentCalls>();

/** What of the execution of `ctx` was sent, as this process knows it by now. */
async function sentIn(holds: HeldCalls, ctx: ContextImpl): Promise<SentCalls | undefined> {
  const root = liveRootOf(ctx);
  if (!(root instanceof ContextImpl)) {
    return undefined;
  }
  const sent = sentCallsOf.get(root) ?? new SentCalls(root);
  sentCallsOf.set(root, sent);
  if (!ctx.ledger) {
    return sent;
  }
  sent.loaded ??= sent.load(holds, heldScopeOf(ctx));
  try {
    await sent.loaded;
  } catch (error) {
    sentCallsOf.delete(root);
    throw ledgerWriteFailed(rootIdOf(ctx), 'sent', error);
  }
  return sent;
}

/**
 * @internal
 * The calls that a `continue` of the turn on `ctx` goes past: code that comes to one of them with
 * other arguments makes it again. Those that nobody knows the outcome of come first.
 */
export async function callsBehind(holds: HeldCalls, ctx: Context): Promise<StuckCall[]> {
  const sent = ctx instanceof ContextImpl ? await sentIn(holds, ctx) : undefined;
  if (!(ctx instanceof ContextImpl) || !ctx.ledger || !sent) {
    return [];
  }
  const { actions } = ctx.ledger;
  return [
    ...sent.behind().map(({ place, name, args, isDone }) => ({
      path: place,
      name,
      args: shownArgs(args),
      finished: isDone === true,
    })),
    ...actions.leftBehind().map((action) => ({
      path: action.place,
      name: action.name,
      args: action.shown,
      finished: action.isFinished,
    })),
  ].sort((one, other) => Number(one.finished) - Number(other.finished));
}

/** @internal The run in `ctx` is over: what its code sent says nothing about another run. */
export async function forgetSent(harness: HoldHost, ctx: Context): Promise<void> {
  sentCallsOf.delete(liveRootOf(ctx));
  await heldCallsOf(harness).dropSent(heldScopeOf(ctx));
}

/** @internal Purges in-memory sent calls beneath `path` when an open-graph path is dropped. */
export function forgetSentWithin(ctx: Context, path: string): void {
  sentCallsOf.get(liveRootOf(ctx))?.forgetWithin(path);
}

/**
 * @internal
 * Notes, before it is sent, that code sends an operation with a lasting effect. What it resolves notes
 * that it finished, or takes that back for one that the server refused, unless an earlier run had
 * sent it too.
 */
export async function noteSent(
  harness: HoldHost,
  {
    path,
    ctx,
    name,
    args,
    key,
  }: CallOfCode & {
    readonly key: string;
  },
): Promise<((cameOf: 'done' | 'refused') => Promise<void>) | undefined> {
  const calls = ctx instanceof ContextImpl ? await sentIn(heldCallsOf(harness), ctx) : undefined;
  if (!(ctx instanceof ContextImpl) || !calls) {
    return undefined;
  }
  const isKnown = calls.has(path);
  const holds = heldCallsOf(harness);
  const scope = heldScopeOf(ctx);
  const callId = holdIdAt(path, name);
  const sent = {
    name,
    place: path,
    args,
    key,
  };
  const keep = async (call: SentCall): Promise<void> => {
    if (ctx.ledger) {
      await holds.noteSent(
        scope,
        {
          callId,
          argsHash: heldArgsHash(name, args),
          sent: call,
        },
        () => mayWriteHolds(ctx),
      );
    }
    calls.add(call);
  };
  if (!isKnown) {
    await keep(sent).catch((error: unknown) => {
      throw ledgerWriteFailed(scope, path, error);
    });
    refuseGivenUp(ctx);
  }
  // Without a note neither the run that goes on nor a person would know of it.
  refuseUnasked(ctx);
  return async (cameOf) => {
    if (cameOf === 'done') {
      // Without this it is one that nobody knows the outcome of, which is no harm.
      await keep({
        ...sent,
        isDone: true,
      }).catch(() => undefined);
      return;
    }
    if (!isKnown) {
      calls.delete(path);
      if (ctx.ledger) {
        await holds.disarm(scope, callId, () => mayWriteHolds(ctx)).catch(() => undefined);
      }
    }
  };
}

/** Whether an earlier run had asked about the call at `path`: then it is none that was sent. */
async function wasAskedAt(harness: HoldHost, { ctx, path }: CallOfCode): Promise<boolean> {
  const asked = await heldCallsOf(harness).list(heldScopeOf(ctx));
  return asked.some(
    ({ place }) => place !== undefined && (place === path || isBeneath(place, path)),
  );
}

/**
 * @internal
 * Stops a call when its code sent the operation before with other arguments and this run does not come
 * to that: it can be the same one, with a time or an id that the code made up anew, and nothing here
 * can tell. The code beside it has time to come to the one that was sent first.
 *
 * @throws NoeticError `turn_stuck` in a turn on record, which a `continue` lets go on;
 *   `connection_outcome_unknown` in any other run; `connection_unavailable` when the harness closes
 *   meanwhile, for the next one to find out.
 */
export async function refuseRepeat(
  harness: HoldHost,
  call: ChangedCall & {
    /** Runs `work` as part of what the code does. */
    ask<T>(work: (ctx: Context) => Promise<T>): Promise<T>;
  },
): Promise<void> {
  const { ctx, path } = call;
  const calls = ctx instanceof ContextImpl ? await sentIn(heldCallsOf(harness), ctx) : undefined;
  if (!(ctx instanceof ContextImpl) || !calls || calls.has(path)) {
    return;
  }
  await ctx.ledger?.isPastAll();
  const left = calls.leftFor(call, ctx);
  if (!left || (await wasAskedAt(harness, call))) {
    return;
  }
  const isOver = (): boolean => isHarnessClosing(harness) || !calls.leftFor(call, ctx);
  // The stop is thrown in there too: as what ends the turn, it is not for the code to catch.
  await call.ask(async () => {
    await ctx.outwait(left.place, isOver);
    if (isHarnessClosing(harness)) {
      throw new NoeticErrorImpl({
        kind: 'connection_unavailable',
        connection: call.connection,
        reason: 'the harness closed',
      });
    }
    const sent = calls.leftFor(call, ctx);
    if (sent) {
      refuseChanged(ctx, call, sent);
    }
  });
}

/** Stops `call`, which can be the one that was `sent` with other arguments. */
function refuseChanged(
  ctx: ContextImpl,
  { args, connection, op }: ChangedCall,
  sent: SentCall,
): never {
  const error = new NoeticErrorImpl({
    kind: 'connection_outcome_unknown',
    connection,
    op,
    key: sent.key,
    changed: {
      sent: sent.args,
      now: args,
    },
  });
  if (ctx.ledger?.isOnRecord) {
    ctx.ledger.refuseAt(
      sent.place,
      `${error.message} If this is another call, send the decision 'continue'`,
    );
  }
  throw error;
}

//#endregion
