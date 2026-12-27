/**
 * The Cloudflare Workflows preset (spec 25 § Cloudflare Workers): one Workflow
 * instance per turn. The instance runs the turn until it parks, then sleeps until
 * the turn's deadline or a wake event, then runs it again, until it ends.
 *
 * The Workflow only decides when the harness runs. What the turn did is in the
 * harness's own storage, so a Workflow step that is retried, or a turn woken
 * twice, replays from the step ledger. Finished steps run again only when the turn failed or
 * was cut and another message ran before the retry, so tools with side effects need an
 * idempotency key. What an instance does next comes from the thread's record: see the table
 * in spec 25 § Cloudflare Workers.
 */

import type {
  AgentHarness,
  AgentHarnessContract,
  ExecuteInput,
  ExecuteOptions,
} from '@noetic-tools/core';
import { isNoeticError, NoeticConfigError } from '@noetic-tools/core';

//#region Types

/** @public The part of a Workflow's `step` this preset uses. A `WorkflowStep` fits. */
export interface WorkflowStepLike {
  do<T>(name: string, callback: () => Promise<T>): Promise<T>;
  waitForEvent(
    name: string,
    options: {
      type: string;
      timeout?: number | string;
    },
  ): Promise<unknown>;
}

/** @public The part of a Workflow instance this preset uses. */
export interface WorkflowInstanceLike {
  sendEvent(event: { type: string; payload?: unknown }): Promise<void>;
}

/** @public The part of a Workflow binding this preset uses. Pass `env.TURNS`. */
export interface WorkflowBindingLike<P> {
  create(options: { id: string; params: P }): Promise<WorkflowInstanceLike>;
  get(id: string): Promise<WorkflowInstanceLike>;
}

/** @public The params of a turn's Workflow instance: what `startTurn` passes to `create`. */
export interface TurnParams {
  threadId: string;
  /** The message's id on the platform it came from. A message delivered twice is one turn. */
  messageId: string;
  input: ExecuteInput;
}

/** @public The harness methods the Workflows preset calls. An `AgentHarness` fits. */
export type TurnHarness = Pick<AgentHarnessContract, 'execute'> &
  Pick<AgentHarness, 'wake' | 'getAgentResponse' | 'getStatus' | 'getStoredThread'>;

/** @public Options for `runTurn`. */
export interface RunTurnOptions {
  /** A harness over durable storage: `runTurn` reads from it which turn has the message. */
  harness: TurnHarness;
  /** The `step` the Workflow's `run` was given. */
  step: WorkflowStepLike;
  /** The instance's params: `event.payload`. */
  turn: TurnParams;
  /** `execute()` options the turn runs with, on its first run and every run after a wake. */
  options?: Omit<ExecuteOptions, 'threadId' | 'messageId'>;
  /**
   * The longest one sleep lasts when the turn has no deadline of its own, such as
   * one waiting on a held tool call, or when the message waits behind another turn.
   * Default 24 hours; a Workflow waits a year at most.
   */
  maxWaitMs?: number;
  now?: () => number;
}

/** @public How a turn's Workflow instance ended. */
export interface TurnOutcome {
  /** The turn's answer. Empty when `gone`. */
  text: string;
  /**
   * True when no answer will come: the turn was interrupted, aborted or abandoned. So it is
   * for a message sent as a steer when that happened to the turn that took it, or that
   * `keptSteers` dropped. A thread keeps the answers
   * of its last 20 turns, so an instance that looks after 20 more have finished resolves `gone`
   * for an answered turn too, as does one whose thread was forgotten.
   */
  gone?: boolean;
}

/** One run of the turn, as a Workflow step records it. */
interface TurnRun {
  text: string;
  parked?: {
    wakeAt?: number;
  };
  gone?: boolean;
  /** Set while the message waits for a turn another instance or Worker has. */
  waiting?: Waiting;
  /** The harness kept no record of the turn it ran. */
  unrecorded?: boolean;
}

/** How long the message has waited, for `lookAgain` and for a turn ahead that does not move. */
interface Waiting {
  /** Epoch ms of the first look that found it waiting. */
  since: number;
  /** Set when no Worker took the message yet: the turn that kept it out, if one was on record. */
  undelivered?: {
    executionId?: string;
  };
  /** The turn ahead, when it was to go on by itself, and when that was first seen. */
  ahead?: {
    executionId: string;
    since: number;
    /** It was parked, with a decision that no Worker had acted on. */
    isDecided?: true;
  };
}

/** What one step runs with: the caller's options, and what the step before it recorded. */
interface StepOptions extends RunTurnOptions, Pick<TurnRun, 'waiting'> {}

/** A turn on record that is this message's own, or that it waits behind. */
interface TurnAt {
  kind: 'own' | 'behind';
  executionId: string;
  /** Set while the turn is parked, with its deadline if it has one. */
  parked?: {
    until?: number;
    /** What it waits for was decided, and no Worker has acted on that yet. */
    isDecided?: true;
  };
  /** The turn failed, or was given up. */
  isStopped: boolean;
  /** It is another message's turn, and answers this one too. */
  isShared: boolean;
}

/**
 * Where a message stands on its thread: its turn finished, was given up or is on record, it
 * waits behind another turn, or it is to run `next`: it waits behind none, or its turn failed
 * and lost the thread to another. `absent` is a message the record does not name.
 */
type Place =
  | {
      kind: 'finished';
      text: string;
    }
  | TurnAt
  | {
      kind: 'absent';
      /** The turn on record, if there is one. */
      executionId?: string;
      /** The thread has no record at all. */
      isUnrecorded?: true;
    }
  | {
      kind: 'next' | 'gone';
    };

//#endregion

//#region Constants

/** @public The event type that wakes a turn's Workflow instance. */
export const TURN_WAKE_EVENT = 'noetic-wake';

/** @public The longest one sleep lasts when the turn has no deadline, by default. */
export const DEFAULT_MAX_WAIT_MS = 24 * 36e5;

/** A Workflow instance id is at most 100 characters of letters, digits, `-` and `_`. */
const INSTANCE_ID_MAX = 100;
const INSTANCE_ID_UNSAFE = /[^a-zA-Z0-9_-]/g;
const SHORTEST_WAIT_MS = 1e3;
/** How long an instance first sleeps before it looks again at a turn that is not its to wake. */
const SHORTEST_LOOK_MS = 6e4;
/**
 * The longest it sleeps. A look is two Workflow steps, so a wait this far apart spends 24 a
 * day: the 1,024 of the Free plan last about six weeks, and the 10,000 that the Paid plan
 * has by default more than a year.
 */
const LONGEST_LOOK_MS = 72e5;
/**
 * How long the turn ahead is left to its own instance once it is due, or stopped running.
 * Workflows retries a step that throws five times by default, 10 s apart and doubling: an
 * instance that is alive is back within about five minutes.
 */
const GRACE_MS = 6e5;
const GONE: TurnRun = {
  text: '',
  gone: true,
};
const HASH_CHARS = 16;
/** How often to see whether a harness that has not answered is still at it. */
const STATUS_POLL_MS = 50;

//#endregion

//#region Helpers

async function shortHash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [
    ...new Uint8Array(digest),
  ]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, HASH_CHARS);
}

/** How long to sleep before the next run: until the deadline, or `maxWaitMs` with none. */
function waitFor(run: TurnRun, options: RunTurnOptions): number {
  const longest = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  const wakeAt = run.parked?.wakeAt;
  if (wakeAt === undefined) {
    return longest;
  }
  return Math.min(longest, Math.max(SHORTEST_WAIT_MS, wakeAt - nowOf(options)));
}

const sleepUntil = (wakeAt: number | undefined): TurnRun => ({
  text: '',
  parked: {
    wakeAt,
  },
});

/** Where the turn's message stands, by the thread's stored record. */
async function placeOf(options: RunTurnOptions): Promise<Place> {
  const { threadId, messageId } = options.turn;
  const stored = await options.harness.getStoredThread(threadId);
  if (!stored) {
    return {
      kind: 'absent',
      isUnrecorded: true,
    };
  }
  const { turn, messages = [] } = stored;
  const message = messages.find(({ id }) => id === messageId);
  if (message?.status === 'answered') {
    return {
      kind: 'finished',
      text: message.text,
    };
  }
  if (message?.status === 'dropped') {
    return {
      kind: 'gone',
    };
  }
  const isInTurn = turn?.messageIds.includes(messageId) === true;
  if (!isInTurn && !message) {
    return {
      kind: 'absent',
      executionId: turn?.executionId,
    };
  }
  if (!turn || message?.status === 'retry') {
    return {
      kind: 'next',
    };
  }
  // A turn made of several messages has the options of the one that started it: it is that one's.
  const isOwn = turn.startedBy === messageId;
  return {
    kind: isOwn ? 'own' : 'behind',
    executionId: turn.executionId,
    // One that was aborted waits for nothing, though a host that died can have left its park on record.
    parked: turn.stopped
      ? undefined
      : turn.parked && {
          until: turn.parked.until,
          ...(turn.decided && {
            isDecided: true,
          }),
        },
    isStopped: turn.stopped === true,
    isShared: isInTurn && !isOwn,
  };
}

function nowOf(options: RunTurnOptions): number {
  return (options.now ?? Date.now)();
}

/**
 * Sleep, and look again. Nothing tells this instance that a turn it does not wake has moved
 * on, so it sleeps about as long as it has waited so far, and no further than the end of
 * the grace of a turn that is due.
 */
function lookAgain(
  options: StepOptions,
  {
    deadline,
    ...waiting
  }: {
    deadline?: number;
  } & Omit<Waiting, 'since'> = {},
): TurnRun {
  const now = nowOf(options);
  const since = options.waiting?.since ?? now;
  const interval = Math.min(LONGEST_LOOK_MS, Math.max(SHORTEST_LOOK_MS, now - since));
  const graceEnd = (deadline ?? Number.POSITIVE_INFINITY) + GRACE_MS;
  // A turn ahead that is due again and again does not get a look each time after a long wait.
  const soonest = now + Math.max(SHORTEST_LOOK_MS, interval / 8);
  const next = now + interval;
  return {
    ...sleepUntil(graceEnd > now ? Math.min(next, Math.max(soonest, graceEnd)) : next),
    waiting: {
      since,
      ...waiting,
    },
  };
}

/** Whether the turn is parked, and waits for a deadline or a decision that is still to come. */
function isWaiting({ parked }: TurnAt): boolean {
  return parked !== undefined && !parked.isDecided;
}

/** Since when the turn at `place` is as it is now, if this instance noted it. Never of one that waits. */
function seenAs({ waiting }: StepOptions, place: TurnAt): Waiting['ahead'] | undefined {
  const seen = waiting?.ahead;
  return !isWaiting(place) &&
    seen?.executionId === place.executionId &&
    seen.isDecided === place.parked?.isDecided
    ? seen
    : undefined;
}

/**
 * Wait behind the turn at `place`, noting since when it has been neither parked nor over, or
 * parked with a decision to act on.
 */
function waitBehind(options: StepOptions, place: TurnAt): TurnRun {
  const { executionId, parked } = place;
  if (isWaiting(place)) {
    return lookAgain(options, {
      deadline: parked?.until,
    });
  }
  return lookAgain(options, {
    deadline: parked?.until,
    ahead: seenAs(options, place) ?? {
      executionId,
      since: nowOf(options),
      ...(parked && {
        isDecided: true,
      }),
    },
  });
}

/** What a place says without the harness running anything, or undefined when it is not enough. */
function runAt(options: StepOptions, place: Place): TurnRun | undefined {
  if (place.kind === 'finished') {
    return {
      text: place.text,
    };
  }
  if (place.kind === 'gone') {
    return GONE;
  }
  return place.kind === 'behind' ? waitBehind(options, place) : undefined;
}

/** What the harness answered: `failed` when it threw, `cut` when the turn waits for its back-off. */
interface Answer {
  failed?: {
    reason: unknown;
  };
  cut?: {
    wakeAt: number;
  };
}

/**
 * What the harness answers once it is done with the thread, or undefined when it has nothing
 * to say: it set the message aside, to be read back from the record.
 */
async function answerOf(options: StepOptions): Promise<Answer | undefined> {
  const answer: Promise<Answer> = options.harness
    .getAgentResponse({
      threadId: options.turn.threadId,
    })
    .catch((reason: unknown) => ({
      failed: {
        reason,
      },
    }));
  const within = (ms: number): Promise<Answer | undefined> =>
    Promise.race([
      answer,
      new Promise<undefined>((resolve) => setTimeout(resolve, ms, undefined)),
    ]);
  let settled = await within(STATUS_POLL_MS);
  while (!settled && isRunning(options)) {
    settled = await within(STATUS_POLL_MS);
  }
  return settled ?? within(0);
}

/**
 * How the turn stands once the harness is done with the thread. The harness answers, or
 * fails, for the last turn it ran, which may be another message's, so the record says whose
 * that is.
 */
async function settledRun(options: StepOptions): Promise<TurnRun> {
  const answer = await answerOf(options);
  const place = await placeOf(options);
  // A turn it shares with another message failed: this instance is the last one left to it.
  const isLast = place.kind === 'behind' && place.isShared && place.isStopped;
  const known = runAt(options, place);
  if (known && !(isLast && answer?.failed && !isLeaseHeld(answer.failed.reason))) {
    return known;
  }
  if (answer?.failed) {
    return failedRun(options, place, answer.failed.reason);
  }
  if (place.kind === 'absent' && place.isUnrecorded) {
    return {
      text: '',
      unrecorded: true,
    };
  }
  if (place.kind === 'absent' || place.kind === 'next') {
    // Its turn failed and another has replaced it, or this harness let go of it. The step is
    // run again, and delivers it.
    throw new Error(`Message "${options.turn.messageId}" has no turn on record yet.`);
  }
  if (place.kind === 'own' && place.parked) {
    return sleepUntil(place.parked.until);
  }
  // A cut turn waits for its back-off (spec 23 § Cut turns). Any other is not running here.
  return answer?.cut ? sleepUntil(answer.cut.wakeAt) : lookAgain(options);
}

/** The harness failed, for a turn that the record does not show to be another message's. */
function failedRun(
  options: StepOptions,
  place: Place,
  reason: unknown,
): Promise<TurnRun> | TurnRun {
  // It failed for another turn, and this message's own runs now or is queued to.
  if (!isOver(place) && isRunning(options)) {
    return settledRun(options);
  }
  // Another Worker is running the turn. That may outlast the retries of this step.
  if (isLeaseHeld(reason)) {
    return lookAgain(
      options,
      place.kind === 'absent'
        ? {
            undelivered: {
              executionId: place.executionId,
            },
          }
        : {},
    );
  }
  throw reason;
}

/** Whether the message's own turn, on record or not, has ended without an answer. */
function isOver(place: Place): boolean {
  return place.kind === 'own' ? place.isStopped : place.kind !== 'absent' && place.kind !== 'next';
}

function isLeaseHeld(error: unknown): boolean {
  return isNoeticError(error) && error.noeticError.kind === 'lease_lost';
}

/**
 * Deliver the message, with its own options. A turn of another message that had stopped goes.
 * Only a message no Worker took yet is sent as it was: later, an `interrupt` could replace a
 * turn sent after it, and a steer go into one.
 */
async function deliver(options: StepOptions, place: Place): Promise<TurnRun> {
  const { harness, turn, waiting } = options;
  const isFirst =
    place.kind === 'absent' && (!waiting || waiting.undelivered?.executionId === place.executionId);
  await harness.execute(turn.input, {
    ...options.options,
    ...(!isFirst && {
      deliveryMode: 'next-turn',
    }),
    threadId: turn.threadId,
    messageId: turn.messageId,
  });
  return settledRun(options);
}

async function firstRun(options: StepOptions): Promise<TurnRun> {
  const place = await placeOf(options);
  if (place.kind === 'own') {
    // The step is run again. Sent again, an `interrupt` would replace itself, and a message
    // that is being given up would no longer be.
    return wakeOwn(options, place);
  }
  return runAt(options, place) ?? deliver(options, place);
}

/**
 * Wake the turn at `place` by name, since the thread may be on another person's by the time
 * the wake looks. Undefined when nothing was woken and the record does not say either.
 */
async function wakeAt(
  options: StepOptions,
  { kind, executionId }: TurnAt,
): Promise<TurnRun | undefined> {
  const woken = await options.harness.wake({
    threadId: options.turn.threadId,
    executionId,
    // The options are this message's. Another person's turn gets the harness's `turnOptions`.
    ...(kind === 'own' && {
      options: options.options,
    }),
  });
  // If the turn is running in this isolate, its answer is the one to wait for.
  return woken.length > 0 || isRunning(options)
    ? settledRun(options)
    : runAt(options, await placeOf(options));
}

/**
 * Whether the turn ahead had its time: past its deadline, or seen neither parked nor over, or with
 * a decision that nobody acts on.
 */
function isLeft(options: StepOptions, place: TurnAt): boolean {
  return [
    place.parked?.until,
    seenAs(options, place)?.since,
  ].some((since) => since !== undefined && since + GRACE_MS <= nowOf(options));
}

/** The message waits behind the turn at `place`, whose own instance may be gone. */
async function runBehind(options: StepOptions, place: TurnAt): Promise<TurnRun> {
  if (isRunning(options) || !isLeft(options, place)) {
    return waitBehind(options, place);
  }
  return place.isStopped
    ? deliver(options, place)
    : ((await wakeAt(options, place)) ?? waitBehind(options, place));
}

async function wokenRun(options: StepOptions): Promise<TurnRun> {
  const place = await placeOf(options);
  if (place.kind === 'next' || options.waiting?.undelivered) {
    return firstRun(options);
  }
  if (place.kind === 'behind') {
    return runBehind(options, place);
  }
  if (place.kind !== 'own') {
    // The record named the message once. It was forgotten since, or its answer pruned.
    return runAt(options, place) ?? GONE;
  }
  return wakeOwn(options, place);
}

async function wakeOwn(options: StepOptions, place: TurnAt): Promise<TurnRun> {
  // Nothing to wake: the turn is stuck until the host settles it, or another has just replaced it.
  return (await wakeAt(options, place)) ?? lookAgain(options);
}

function isRunning({ harness, turn }: RunTurnOptions): boolean {
  return (
    harness.getStatus({
      threadId: turn.threadId,
    }).kind !== 'idle'
  );
}

/** Sleeps until the wake event or the deadline, whichever is first. */
async function sleep(step: WorkflowStepLike, name: string, ms: number): Promise<void> {
  try {
    await step.waitForEvent(name, {
      type: TURN_WAKE_EVENT,
      timeout: ms,
    });
  } catch {
    // A Workflow raises when the wait times out: the deadline came with no event.
  }
}

//#endregion

//#region Public API

/**
 * @public
 * The id of the Workflow instance that runs a turn. The same thread and message
 * give the same id, so a message delivered twice starts one instance.
 */
export async function turnInstanceId(threadId: string, messageId: string): Promise<string> {
  // The readable part is for a person looking at a list of instances. The hash is
  // what tells turns apart: joined with a dash, ("a-b", "c") and ("a", "b-c") read
  // the same, so it is taken over the pair, not over the joined text.
  const readable = `${threadId}-${messageId}`.replace(INSTANCE_ID_UNSAFE, '_').replace(/^-/, '_');
  const hash = await shortHash(
    JSON.stringify([
      threadId,
      messageId,
    ]),
  );
  return `${readable.slice(0, INSTANCE_ID_MAX - HASH_CHARS - 1)}_${hash}`;
}

/**
 * @public
 * Run a turn to its end from inside a Workflow's `run`. Call it with the `step`
 * and `event.payload` the Workflow was given, and return what it resolves.
 *
 * Several messages on one thread have an instance each. An instance wakes only its own
 * turn, with its own `options`, and resolves that turn's answer. A turn whose
 * instance is gone is woken by the one behind it, with the harness's `turnOptions`.
 *
 * @throws NoeticConfigError `WORKFLOW_TURN_NOT_RECORDED` when the harness has no durable storage.
 *
 * @example
 * ```ts
 * export class Turns extends WorkflowEntrypoint<Env, TurnParams> {
 *   async run(event: WorkflowEvent<TurnParams>, step: WorkflowStep) {
 *     return runTurn({ harness: buildHarness(this.env), step, turn: event.payload });
 *   }
 * }
 * ```
 */
export async function runTurn(options: RunTurnOptions): Promise<TurnOutcome> {
  let run = await options.step.do('turn-0', () => firstRun(options));
  for (let n = 1; run.parked; n += 1) {
    await sleep(options.step, `wait-${n}`, waitFor(run, options));
    const woken: StepOptions = {
      ...options,
      waiting: run.waiting,
    };
    run = await options.step.do(`turn-${n}`, () => wokenRun(woken));
  }
  // Outside the step, so that it is not retried: each retry would run the turn again.
  if (run.unrecorded) {
    throw new NoeticConfigError({
      code: 'WORKFLOW_TURN_NOT_RECORDED',
      message: `The harness given to runTurn kept no record of thread "${options.turn.threadId}": it has no durable storage.`,
      hint: 'Give the harness durable storage, such as `environment: { storage: { adapter: createD1Storage(…) } }`: a turn that parks is resumed from it, and it says whose answer is whose.',
    });
  }
  return {
    text: run.text,
    ...(run.gone
      ? {
          gone: true,
        }
      : {}),
  };
}

/**
 * @public
 * Start the Workflow instance for a message's turn. A message delivered again
 * finds the instance it already started. Resolves the instance id.
 */
export async function startTurn(
  binding: WorkflowBindingLike<TurnParams>,
  turn: TurnParams,
): Promise<string> {
  const id = await turnInstanceId(turn.threadId, turn.messageId);
  try {
    await binding.create({
      id,
      params: turn,
    });
  } catch (error) {
    // `create` throws for an id that exists; anything else is a real failure.
    await binding.get(id).catch(() => {
      throw error;
    });
  }
  return id;
}

/**
 * @public
 * Wake a turn's Workflow instance before its deadline: the event it waits for
 * arrived, or a person answered a held call. An event sent before the instance
 * reaches its wait is kept for it.
 */
export async function wakeTurn(
  binding: WorkflowBindingLike<TurnParams>,
  instanceId: string,
): Promise<void> {
  const instance = await binding.get(instanceId);
  await instance.sendEvent({
    type: TURN_WAKE_EVENT,
    payload: {},
  });
}

//#endregion
