/**
 * What became of the decisions about held calls that the hosts of `_two-hosts.ts` were sent:
 * "What was decided is therefore always acted on: allowed calls run, denied ones are answered
 * as denied" (spec 08 § Held tool calls).
 */

import type { DecisionItem, PathsItem } from '@noetic-tools/types';
import type { StoredHold } from './_stored-thread';

//#region Types

type CallAction = 'allow' | 'deny';

interface HostState {
  readonly name: string;
  readonly isDead: boolean;
}

interface SentAnswer {
  readonly host: string;
  readonly callId: string;
  readonly action: CallAction;
}

/** A call that a person decided. */
interface Decided {
  /** The execution that holds it. */
  readonly about: string;
  readonly action: CallAction;
  /** The host that ran it last. */
  ranOn?: HostState;
  /** What the model was told of it. */
  output?: string;
  /** The turn was told to run from the top: "A `restart` gives up every decision before it" (spec 23). */
  isGivenUp?: true;
}

/** A call that was closed with no answer. */
interface Skipped {
  readonly host: string;
  /** The execution that held it. */
  readonly about: string;
  /**
   * It was open on a host that took the turn up, and a person answered it there: "A host that
   * dies before the round records leaves the calls open: the next host asks about them again"
   * (spec 08 § Steers).
   */
  isAnswered?: true;
  /** No steer explains it, but an `interrupt` that its host was sent: the turn ends then. */
  isStopped?: true;
}

/** A steer that the thread has, or that its host has yet to store, and how often it was sent. */
interface KnownSteer {
  readonly text: string;
  readonly copies: number;
}

//#endregion

//#region Helpers

const DENIED = /^Tool call denied/;
const SKIPPED = /^Skipped: a new message arrived/;
const MAY_HAVE_RUN = /It may have taken effect\.$/;
const ROUND = /@(\d+)\./;

/** The model's id of a call that is held as `heldAs`, which names the call's place too in a path. */
export function callOf(heldAs: string): string {
  return heldAs.replace(/@\w{1,12}$/, '');
}

function answersOf(host: string, decisions: ReadonlyArray<DecisionItem | PathsItem>): SentAnswer[] {
  return decisions.flatMap((item) => {
    if (item.type !== 'noetic:decision' || !('callId' in item) || !('action' in item)) {
      return [];
    }
    const { callId, action } = item;
    return callId !== undefined && (action === 'allow' || action === 'deny')
      ? [
          {
            host,
            callId: callOf(callId),
            action,
          },
        ]
      : [];
  });
}

function wrongEnd(
  callId: string,
  { action, ranOn, output }: Pick<Decided, 'action' | 'ranOn' | 'output'>,
): string | undefined {
  if (output === undefined) {
    return `${callId} was decided (${action}), and the model never heard of it`;
  }
  const isDone =
    action === 'allow' ? ranOn !== undefined && callId.startsWith(output) : DENIED.test(output);
  return isDone ? undefined : `${callId} was decided (${action}), but came to "${output}"`;
}

//#endregion

//#region Public API

/** Whether the model is told that a steer skipped the call. */
export function isSkipped(output: string): boolean {
  return SKIPPED.test(output);
}

export class Decisions {
  private readonly sent: SentAnswer[] = [];
  private readonly decided = new Map<string, Decided>();
  /** Calls that were closed, unanswered, in a turn that goes on. */
  private readonly skipped = new Map<string, Skipped>();
  /** What the model had heard in each round. */
  private readonly heard = new Map<number, ReadonlyArray<string>>();

  constructor(private readonly report: (problem: string) => void) {}

  /** `host` is sent `decisions`. Resolves what to call when it accepts them. */
  send(host: string, decisions: ReadonlyArray<DecisionItem | PathsItem>): () => void {
    const answers = answersOf(host, decisions);
    this.sent.push(...answers);
    return () => {
      for (const { callId, action } of answers) {
        // A path is decided about in the same way, and is not a call.
        if (callId.includes('@') && this.decided.get(callId)?.action !== action) {
          this.report(
            `${host} accepted a decision (${action}) about ${callId} and did not keep it`,
          );
        }
      }
    };
  }

  /** `host` stored an answer to the call. */
  land(host: string, about: string, heldAs: string, { resolution }: StoredHold): void {
    const callId = callOf(heldAs);
    const skipped = this.skipped.get(callId);
    if (skipped?.host === host) {
      this.reportClosed(callId, skipped);
    } else if (skipped) {
      skipped.isAnswered = true;
    }
    const stored = resolution?.action;
    const action = this.sent.find(
      (answer) =>
        answer.host === host && answer.callId === callId && (answer.action === stored || !stored),
    )?.action;
    if (action === undefined) {
      this.report(`${host} stored ${String(stored)} for ${callId}, which nobody told it`);
    }
    const told = action ?? this.sent.find((answer) => answer.callId === callId)?.action;
    if (told) {
      this.decided.set(callId, {
        about,
        action: told,
      });
    }
  }

  /** `host` runs the call. A run that its host did not live to record is made again. */
  run(host: HostState, callId: string): void {
    const call = this.decided.get(callId);
    if (call?.action !== 'allow') {
      this.report(`${callId} ran on ${host.name}, but was ${call ? 'denied' : 'never allowed'}`);
    }
    if (!call) {
      return;
    }
    if (call.ranOn && !call.ranOn.isDead) {
      this.report(`${callId} ran on ${host.name} after ${call.ranOn.name} had run it`);
    }
    call.ranOn = host;
  }

  /**
   * `host` closed the call with no answer, while there were `steers`. Only one that the model had
   * not heard when it asked for the call explains it. Then `tell` has to show it, whichever host
   * runs, or a person has to have answered the call after all. With `isStopped`, the host was
   * sent an `interrupt`: "its held calls are cleared" (spec 08 § Held tool calls) as the turn ends.
   */
  skip(
    {
      host,
      about,
      steers,
      isStopped = false,
    }: Pick<Skipped, 'host' | 'about'> & {
      readonly steers: ReadonlyArray<KnownSteer>;
      readonly isStopped?: boolean;
    },
    heldAs: string,
  ): void {
    const callId = callOf(heldAs);
    const skipped = {
      host,
      about,
    };
    const heard = this.heardAsking(callId);
    const isExplained = steers.some(
      ({ text, copies }) => copies > heard.filter((each) => each === text).length,
    );
    if (!isExplained && !isStopped) {
      this.reportClosed(callId, skipped);
      return;
    }
    this.skipped.set(
      callId,
      isExplained
        ? skipped
        : {
            ...skipped,
            isStopped: true,
          },
    );
  }

  /** The model, which has heard these messages, may ask for calls. */
  ask(round: number, heard: ReadonlyArray<string>): void {
    this.heard.set(round, heard);
  }

  /** The model is told what came of the call, when it has heard these messages. */
  tell(callId: string, output: string, heard: ReadonlyArray<string>): void {
    const skipped = this.skipped.get(callId);
    this.skipped.delete(callId);
    const isShown = heard.length > this.heardAsking(callId).length;
    if (skipped && !skipped.isAnswered && MAY_HAVE_RUN.test(output)) {
      // "A call known not to have started" is left out, or said not to have run (spec 08 § Delivery Modes).
      this.report(`the model was told that ${callId} may have run, which nobody had allowed`);
    } else if (isSkipped(output) && !isShown) {
      this.report(`the model was told that ${callId} was skipped, and shown no new message`);
    } else if (skipped && !skipped.isAnswered && (skipped.isStopped || !isSkipped(output))) {
      this.reportClosed(callId, skipped);
    }
    const call = this.decided.get(callId);
    if (call && call.output === undefined) {
      call.output = output;
    }
  }

  /** The turn is to run from the top, where the model asks for its calls anew. */
  restart(executionId: string): void {
    for (const call of this.decided.values()) {
      if (call.about === executionId) {
        call.isGivenUp = true;
      }
    }
    for (const [callId, { about }] of this.skipped) {
      if (about === executionId) {
        this.skipped.delete(callId);
      }
    }
  }

  /** The turn ended early: the `interrupt` that explains a closed call did end it. */
  stop(executionId: string): void {
    for (const [callId, { about, isStopped }] of this.skipped) {
      if (isStopped && about === executionId) {
        this.skipped.delete(callId);
      }
    }
  }

  /** Every call that was decided was acted on, but in a turn that ended early. */
  checkEnd(isEndedEarly: (executionId: string) => boolean): void {
    for (const [callId, skipped] of this.skipped) {
      if (!isEndedEarly(skipped.about)) {
        this.reportClosed(callId, skipped);
      }
    }
    for (const [callId, call] of this.decided) {
      const wrong = call.isGivenUp || isEndedEarly(call.about) ? undefined : wrongEnd(callId, call);
      if (wrong) {
        this.report(wrong);
      }
    }
  }

  /** What the model had heard when it asked for the call. */
  private heardAsking(callId: string): ReadonlyArray<string> {
    return this.heard.get(Number(ROUND.exec(callId)?.[1])) ?? [];
  }

  private reportClosed(callId: string, { host }: Skipped): void {
    this.report(`${host} closed ${callId}, which nobody had answered, for no reason`);
  }
}

//#endregion
