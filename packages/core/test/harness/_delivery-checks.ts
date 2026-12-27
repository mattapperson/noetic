/**
 * What the two-host driver checks as a turn begins, a tool runs or a host tells what became of a
 * turn: the order of the messages, what a cut turn had finished, and what senders are told.
 */

import type { DeliveryMode } from '@noetic-tools/types';
import { z } from 'zod';
import { SessionRunner } from '../../src/runtime/session-runner';
import type { StoredRecord } from './_stored-thread';

//#region Types

type SentMode = DeliveryMode | 'unsure';

interface Sending {
  readonly text: string;
  readonly host: string;
  /** `unsure` for an `interrupt` with a decision, which steers that turn unless it runs there. */
  readonly mode: SentMode;
  /** What the record kept as this was sent. */
  readonly kept: ReadonlySet<string>;
  /** No turn was on record, and the host had a message that was still to begin one. */
  readonly isOpening: boolean;
  /** An `interrupt` that the host had, and that another one sent there had gone ahead of. */
  readonly isOvertaken: boolean;
}

type Turn = NonNullable<StoredRecord['turn']>;

/** What a host was about to open a turn with. The thread still has what it only `kept`, for any host. */
type OpeningDelivery = Pick<NonNullable<SessionRunner['delivery']>, 'ids' | 'kept'>;

interface Change {
  readonly host: string;
  readonly before: StoredRecord | undefined;
  readonly after: StoredRecord | undefined;
}

//#endregion

//#region Helpers

export const UserSchema = z.object({
  role: z.literal('user'),
  content: z.union([
    z.string(),
    z.array(
      z.looseObject({
        text: z.string().optional(),
      }),
    ),
  ]),
});

/** What the user said, in the items of a conversation. */
export function textsOf(input: ReadonlyArray<unknown>): string[] {
  return input.flatMap((entry) => {
    const user = UserSchema.safeParse(entry);
    if (!user.success) {
      return [];
    }
    const { content } = user.data;
    return typeof content === 'string'
      ? [
          content,
        ]
      : content.flatMap(({ text }) =>
          text === undefined
            ? []
            : [
                text,
              ],
        );
  });
}

const countOf = (record: StoredRecord | undefined, text: string): number =>
  textsOf(record?.items ?? []).filter((each) => each === text).length;

/** An `interrupt` goes ahead of what was sent before it. */
const NOT_IN_ORDER: ReadonlySet<SentMode | undefined> = new Set([
  'interrupt',
  'unsure',
]);

const STEP_KEY = /^execution:([^:]+):ledger:\d+$/;

/** The record of a call, whose place ends in its id. */
const CallSchema = z.object({
  kind: z.literal('callModel:call'),
  path: z.string(),
});

/** What a call is for, without what makes its id the only one. */
const purposeOf = (callId: string): string => callId.replace(/@.*/, '');

const idsOf = (steers: StoredRecord['steers'] | undefined): string[] =>
  (steers ?? []).map(({ id }) => id);

/** Whether what the turn had finished goes along when its messages run with an `interrupt`. */
const goesOn = ({ stuck, stopped, restart, sentAgain }: Turn): boolean =>
  !stuck && !stopped && !restart && !sentAgain?.length;

/** Whether the turn waits for an answer, or goes on with one. */
const isWaiting = ({ parked, stuck, stopped, answerReady }: Turn): boolean =>
  stopped === undefined && (parked !== undefined || stuck !== undefined || answerReady === true);

//#endregion

//#region Public API

export class DeliveryChecks {
  private readonly sendings: Sending[] = [];
  /** By execution, what the calls that it has a result of were for. */
  private readonly finished = new Map<string, Set<string>>();
  /** The turn that last left the record without an answer, and those that the present one must not repeat. */
  private left: Turn | undefined;
  private done: ReadonlySet<string> = new Set();
  /** How many messages had been sent as the turn on record began, and as the one before it did. */
  private began = 0;
  private leftBegan = 0;
  /** Whether the turn on record has waited there, and whether the one before it had. */
  private hasWaited = false;
  private leftHadWaited = false;
  /** By host, how often it said that each message has no answer. */
  private readonly told = new Map<string, Map<string, number>>();

  /** By host, the messages that it said anything of: an answer, or why there is none. */
  private readonly heard = new Map<string, Set<string>>();
  /** The messages that a finished turn on record began with. */
  private onRecord: ReadonlySet<string> = new Set();
  /** The steers that one had, each with the hosts that ran or finished it: there it was heard. */
  private readonly steered = new Map<string, Set<string>>();

  /** The messages that a turn has begun with, and how many had been sent as the last one began. */
  private readonly begun = new Map<string, number>();
  /** By `interrupt`, the messages of a turn that it stopped as that opened. */
  private readonly stopped = new Map<string, ReadonlySet<string>>();
  /** Those of them that came as a turn was on record: what is kept can be there for after that one. */
  private readonly stoppedBehind = new Set<string>();

  /** By `interrupt`, the messages of a turn that its own host had to open, and that it stopped. */
  private readonly stoppedHere = new Map<string, ReadonlySet<string>>();

  constructor(private readonly report: (problem: string) => void) {}

  send(
    sending: Omit<Sending, 'kept' | 'isOpening' | 'isOvertaken'>,
    record: StoredRecord | undefined,
  ): void {
    const kept = new Set(idsOf(record?.steers));
    const sentHere = this.sendings.filter(({ host }) => host === sending.host);
    this.sendings.push({
      ...sending,
      kept,
      isOpening:
        !record?.turn && sentHere.some(({ text }) => !this.begun.has(text) && !kept.has(text)),
      isOvertaken: this.isOvertaken(sending, sentHere),
    });
  }

  /** "Sent again while it waits so, it is a copy" (spec 23a § New or a copy), but for one given up. */
  private isOvertaken(
    { host, text }: Pick<Sending, 'host' | 'text'>,
    sentHere: ReadonlyArray<Sending>,
  ): boolean {
    const first = sentHere.findIndex((each) => each.text === text);
    const isGivenUp = (this.told.get(host)?.get(text) ?? 0) > 0;
    return (
      first !== -1 &&
      !isGivenUp &&
      sentHere.slice(first).some((each) => each.text !== text && each.mode === 'interrupt')
    );
  }

  /** The `interrupt` came as a host opened a turn with the messages. */
  stopOpening(
    interrupt: string,
    { ids: texts, kept }: OpeningDelivery,
    record: StoredRecord | undefined,
  ): void {
    if (!kept) {
      this.stoppedHere.set(interrupt, new Set(texts));
    }
    if (record?.turn) {
      this.stoppedBehind.add(interrupt);
    }
    this.stopped.set(
      interrupt,
      new Set([
        ...(this.stopped.get(interrupt) ?? []),
        ...texts,
      ]),
    );
  }

  private noteSteers({ host, before, after }: Change): void {
    const known = new Set(before?.done.map(({ executionId }) => executionId));
    for (const { executionId, steers = [] } of after?.done ?? []) {
      if (known.has(executionId)) {
        continue;
      }
      for (const text of steers) {
        this.checkHeard(host, text, {
          before,
          after,
        });
        this.steered.set(text, (this.steered.get(text) ?? new Set()).add(host));
      }
    }
  }

  /**
   * A turn that says it took a steer had the model hear it: one that the conversation has from an
   * earlier turn is new, "and runs once" (spec 23a § New or a copy).
   */
  private checkHeard(host: string, text: string, { before, after }: Omit<Change, 'host'>): void {
    const had = countOf(before, text);
    if (had > 0 && countOf(after, text) <= had) {
      this.report(`${host} answered the steer ${text}, which the model had only heard before`);
    }
  }

  /** A host wrote something of an execution. */
  observeStep(key: string, value: unknown): void {
    const [, executionId] = STEP_KEY.exec(key) ?? [];
    const { path } = CallSchema.safeParse(value).data ?? {};
    const callId = path?.split('/call:').at(-1);
    if (executionId === undefined || callId === undefined) {
      return;
    }
    const finished = this.finished.get(executionId) ?? new Set();
    this.finished.set(executionId, finished.add(purposeOf(callId)));
  }

  /** "What its turn had finished" stands (spec 23a § New or a copy): its tools do not run again. */
  runTool(host: string, callId: string): void {
    if (this.done.has(purposeOf(callId))) {
      this.report(`${host} ran ${purposeOf(callId)} again, which the cut turn had finished`);
    }
  }

  observe(change: Change): void {
    const { before, after } = change;
    this.onRecord = new Set(after?.done.flatMap(({ messageIds }) => messageIds));
    this.noteSteers(change);
    this.checkKept(change);
    const [was, is] = [
      before?.turn,
      after?.turn,
    ];
    if (is?.restart) {
      // "Every step runs again, effects included" (spec 23 § Stuck turns).
      this.finished.delete(is.executionId);
    }
    if (was?.executionId === is?.executionId) {
      this.hasWaited ||= is !== undefined && isWaiting(is);
      return;
    }
    if (was) {
      const isDone = after?.done.some(({ executionId }) => executionId === was.executionId);
      this.left = isDone ? undefined : was;
      this.leftBegan = this.began;
      this.leftHadWaited = this.hasWaited;
      this.hasWaited = false;
    }
    this.done = new Set();
    if (!is) {
      return;
    }
    this.checkBegin(change, is);
    this.hasWaited = isWaiting(is);
    this.began = this.sendings.length;
    this.left = undefined;
  }

  /**
   * `host` says that a turn with the messages has an answer, or was given up. Each sending is told
   * once. A turn can have a message that another host was sent too: that sending counts as well.
   */
  tell(host: string, texts: ReadonlyArray<string>, what: 'answered' | 'aborted'): void {
    const told = this.told.get(host) ?? new Map<string, number>();
    this.told.set(host, told);
    for (const text of texts) {
      const count = told.get(text) ?? 0;
      const sent = this.sendings.filter((each) => each.text === text);
      if (sent.some((each) => each.host === host) && count >= sent.length) {
        this.report(`${host} said ${what} of ${text}, which it had said to have no answer`);
      }
      if (what === 'aborted') {
        told.set(text, count + 1);
      }
    }
  }

  /** `host` told whoever sent the messages there of an answer, or, with `hasNone`, that there is none. */
  hear(host: string, texts: ReadonlyArray<string>, hasNone = false): void {
    const heard = this.heard.get(host) ?? new Set();
    this.heard.set(host, heard);
    for (const text of texts) {
      heard.add(text);
      if (hasNone && this.onRecord.has(text)) {
        this.report(`${host} said that ${text} has no answer, which the record has`);
      }
    }
  }

  /**
   * "What becomes of each message is told by the record" (spec 23a § New or a copy): a host that is
   * asked at the end has said something of each message that it was sent and that has an answer, and
   * does not say that the last of them got none. `refusal` is why it has no response.
   */
  checkTold(host: string, refusal: string | undefined): void {
    const sent = this.sendings.filter(
      (each) =>
        each.host === host &&
        (this.onRecord.has(each.text) ||
          // The events of a turn that ran here do not name the steers that it took.
          this.steered.get(each.text)?.has(host) === false),
    );
    for (const { text } of sent) {
      if (!this.heard.get(host)?.has(text)) {
        this.report(`${host} never said what became of ${text}, which has an answer`);
      }
    }
    const last = this.sendings.findLast((each) => each.host === host);
    if (last && sent.includes(last) && refusal?.includes('No turn began here')) {
      this.report(`${host} says that no turn began for ${last.text}, which has an answer`);
    }
  }

  //#region Order

  /** The place of the message among all that was sent, if it was sent once. */
  private placeOf(text: string, host?: string): number | undefined {
    const at = this.sendings.findIndex((each) => each.text === text);
    const isOnce = at === this.sendings.findLastIndex((each) => each.text === text);
    const isHere = host === undefined || this.sendings[at]?.host === host;
    return at !== -1 && isOnce && isHere ? at : undefined;
  }

  private modeOf(text: string): SentMode | undefined {
    return this.sendings.find((each) => each.text === text)?.mode;
  }

  /** What `host` had been sent waits on record in the order sent, steers too. */
  private checkKept({ host, before, after }: Change): void {
    const had = new Set(idsOf(before?.steers));
    const kept = idsOf(after?.steers);
    for (const [at, text] of kept.entries()) {
      const place = had.has(text) ? undefined : this.placeOf(text, host);
      const ahead = kept
        .slice(0, at)
        .find((other) => (this.placeOf(other, host) ?? -1) > (place ?? Number.POSITIVE_INFINITY));
      if (ahead !== undefined) {
        this.report(`${host} kept ${text} behind ${ahead}, which was sent after it`);
      }
    }
  }

  private checkBegin({ host, before, after }: Change, turn: Turn): void {
    const ofLeft = this.left?.messageIds ?? [];
    const texts = turn.messageIds.filter((text) => !ofLeft.includes(text));
    const kept = idsOf(before?.steers).filter((text) => texts.includes(text));
    const interrupt = this.lastInterruptOf(host, texts);
    this.keepFinished(host, turn, idsOf(before?.steers));
    this.checkMeant(host, turn, idsOf(before?.steers));
    this.checkKeptOrder(host, texts, kept);
    for (const text of turn.messageIds) {
      this.begun.set(text, this.sendings.length);
    }
    this.checkSent(host, texts);
    this.checkInterrupt(host, {
      texts,
      kept,
      interrupt,
    });
    this.checkStopped(host, texts, idsOf(before?.steers));
    this.checkLeft(
      host,
      texts,
      idsOf(after?.steers).filter((text) => idsOf(before?.steers).includes(text)),
    );
  }

  /** The last `interrupt` that `host` was sent, if it is among `texts`. */
  private lastInterruptOf(host: string, texts: ReadonlyArray<string>): string | undefined {
    const last = this.sendings.findLast(
      (each) => each.host === host && each.mode === 'interrupt' && !each.isOvertaken,
    );
    return last && texts.includes(last.text) ? last.text : undefined;
  }

  /**
   * "An interrupt stops the turn that the thread has as it is sent, and no other" (spec 08 § Delivery
   * Modes): one that waits, and began after that with a message that `host` had not been sent, goes on.
   * An interrupt that the thread `kept` waited for it, and somebody else ended it.
   */
  private checkMeant(host: string, turn: Turn, kept: ReadonlyArray<string>): void {
    const { left } = this;
    const starter = turn.startedBy ?? turn.messageIds[0];
    const at = this.sendings.findLastIndex(
      (each) => each.text === starter && each.host === host && each.mode === 'interrupt',
    );
    if (!left || !isWaiting(left) || left.sentAgain || starter === undefined) {
      return;
    }
    if (at === -1 || at >= this.leftBegan || kept.includes(starter)) {
      return;
    }
    const sentBefore = this.sendings.slice(0, at).filter((each) => each.host === host);
    // What the thread kept can be in the turn that opens here too, beside a message sent here.
    const { isOpening = false, kept: keptThen } = this.sendings[at] ?? {};
    const isOpenHere = left.messageIds.every(
      (id) =>
        sentBefore.some(({ text }) => text === id) ||
        (isOpening && keptThen?.has(id)) ||
        this.stoppedHere.get(starter)?.has(id),
    );
    if (!isOpenHere) {
      this.report(
        `${host} replaced ${left.messageIds.join()} with ${starter}, which was sent before that began`,
      );
    }
  }

  /**
   * The cut turn's own messages came again, and then an `interrupt`: they are answered with it. What
   * the thread keeps can come again between the two.
   */
  private keepFinished(host: string, turn: Turn, kept: ReadonlyArray<string>): void {
    const { left } = this;
    const interrupt = this.lastInterruptOf(host, turn.messageIds);
    if (!left || !goesOn(left) || interrupt === undefined) {
      return;
    }
    const lastOf = (text: string): number =>
      this.sendings.findLastIndex((each) => each.text === text && each.host === host);
    const own = left.messageIds.map(lastOf);
    const isBetween = kept
      .map(lastOf)
      .every((at) => at === -1 || (at > Math.max(...own) && at < lastOf(interrupt)));
    const isAhead = left.messageIds.every((text) => turn.messageIds.includes(text));
    // An earlier `interrupt` had given the turn up: what came again after that is new.
    const wasGivenUp = this.sendings
      .slice(this.leftBegan, Math.max(...own))
      .some(({ mode }) => NOT_IN_ORDER.has(mode));
    if (
      !wasGivenUp &&
      isAhead &&
      isBetween &&
      !own.includes(-1) &&
      Math.max(...own) < lastOf(interrupt)
    ) {
      this.done = new Set(this.finished.get(left.executionId));
    }
  }

  private checkPlaces(
    texts: ReadonlyArray<string>,
    order: ReadonlyArray<string>,
    what: string,
  ): void {
    const ran = texts.filter((text) => order.includes(text));
    if (ran.join() !== order.join()) {
      this.report(`${what} ${ran.join()}`);
    }
  }

  /** What was kept runs in that order, but for what `goesAhead`. */
  private checkKeptOrder(
    host: string,
    texts: ReadonlyArray<string>,
    kept: ReadonlyArray<string>,
  ): void {
    const ran = texts.filter((text) => kept.includes(text));
    const isWrong = ran.some((text, at) =>
      ran.slice(at + 1).some((passed) => {
        const between = kept.slice(kept.indexOf(passed) + 1);
        return between.includes(text) && !this.goesAhead(host, text, passed, kept);
      }),
    );
    if (isWrong) {
      this.report(`${host} ran what was kept as ${kept.join()} in the order ${ran.join()}`);
    }
  }

  /**
   * "It is moved only when another harness kept it behind a message that was sent to this harness
   * after it", and "what the other harness kept in between goes ahead too when it was sent no later
   * than this message" (spec 23 § A message for a parked thread). So `passed` can be one that it was
   * kept behind and that was sent later, to any host, when one of those ahead of `passed` is the
   * message that it goes ahead of.
   */
  private goesAhead(
    host: string,
    text: string,
    passed: string,
    kept: ReadonlyArray<string>,
  ): boolean {
    const firstOf = (id: string, to?: string): number =>
      this.sendings.findIndex((each) => each.text === id && (to === undefined || each.host === to));
    const upToPassed = kept.slice(0, kept.indexOf(passed) + 1);
    return kept.slice(kept.indexOf(text)).some((moved) => {
      const at = firstOf(moved, host);
      const isMoved = at !== -1 && upToPassed.some((each) => at < firstOf(each, host));
      const isPassed =
        at < firstOf(passed, host) ||
        firstOf(moved) < firstOf(passed) ||
        at < this.sentSinceBegun(passed);
      return isMoved && isPassed && firstOf(text) <= firstOf(moved);
    });
  }

  /** Where the message was sent again after a turn began with it: its place is from then on. */
  private sentSinceBegun(text: string): number {
    const from = this.begun.get(text);
    return from === undefined
      ? -1
      : this.sendings.findIndex((each, at) => at >= from && each.text === text);
  }

  /** Of the messages that were sent once, and to this host, none runs ahead of an earlier one. */
  private checkSent(host: string, texts: ReadonlyArray<string>): void {
    const own = texts.filter(
      (text) => !NOT_IN_ORDER.has(this.modeOf(text)) && this.placeOf(text, host) !== undefined,
    );
    const inOrder = own.toSorted((a, b) => (this.placeOf(a) ?? 0) - (this.placeOf(b) ?? 0));
    this.checkPlaces(texts, inOrder, `${host} was sent ${inOrder.join()}, and ran`);
  }

  /**
   * Whether another turn can have waited on record as the interrupt was to begin: then "the interrupt
   * stops nothing: it waits behind that turn as a `next-turn` message does" (spec 08 § Delivery Modes).
   */
  private canHaveMissed(host: string, interrupt: string): boolean {
    const at = this.sendings.findLastIndex((each) => each.host === host && each.text === interrupt);
    return this.leftHadWaited && at < this.leftBegan;
  }

  /**
   * Whether `host` was sent the message before the `interrupt`, and nothing kept it by then: "its
   * messages join the turn the interrupt starts", and "the model sees them first" (spec 08 § Delivery
   * Modes). A copy that another host keeps after that changes nothing.
   */
  private wasSentAhead(host: string, text: string, interrupt: string | undefined): boolean {
    const at = this.sendings.findLastIndex((each) => each.host === host && each.text === interrupt);
    return (
      this.sendings
        .slice(0, Math.max(at, 0))
        .some((each) => each.host === host && each.text === text) &&
      this.sendings[at]?.kept.has(text) === false
    );
  }

  /**
   * "Messages the thread had kept join it as well, ahead of the interrupt" (spec 08 § Delivery Modes),
   * when that came as their turn opened. So do those kept before them, which that turn has too.
   */
  private checkStopped(
    host: string,
    texts: ReadonlyArray<string>,
    kept: ReadonlyArray<string>,
  ): void {
    const isPlain = (text: string): boolean => this.modeOf(text) === 'next-turn';
    for (const [interrupt, stopped] of this.stopped) {
      const sent = this.sendings.filter((each) => each.text === interrupt);
      const at = texts.indexOf(interrupt);
      const isHere = sent.every((each) => each.host === host && each.mode === 'interrupt');
      const hasMissed = kept.includes(interrupt) || this.canHaveMissed(host, interrupt);
      if (at === -1 || !isHere || hasMissed || this.stoppedBehind.has(interrupt)) {
        continue;
      }
      const last = kept.findLastIndex((text) => isPlain(text) && stopped.has(text));
      // A steer among them can be dropped: `keptSteers` says so.
      const behind = kept
        .slice(0, last + 1)
        .filter((text) => isPlain(text) || texts.includes(text))
        .filter((text) => !texts.slice(0, at).includes(text));
      if (behind.length > 0) {
        this.report(
          `${host} ran ${interrupt} without ${behind.join()} ahead, whose turn it stopped`,
        );
      }
    }
  }

  /** "An `interrupt` goes ahead of the kept messages" (spec 23 § A message for a parked thread). */
  private checkInterrupt(
    host: string,
    {
      texts,
      kept,
      interrupt,
    }: {
      texts: ReadonlyArray<string>;
      kept: ReadonlyArray<string>;
      interrupt: string | undefined;
    },
  ): void {
    // One that came with a decision about the turn was kept itself: its place is its own.
    const isNew =
      interrupt !== undefined && !kept.includes(interrupt) && !this.canHaveMissed(host, interrupt);
    const at = isNew ? texts.indexOf(interrupt) : -1;
    const wasOpening = (text: string): boolean =>
      kept
        .slice(kept.indexOf(text))
        .some((later) => texts.some((other) => this.stopped.get(other)?.has(later)));
    const ahead = kept.filter(
      (text) =>
        this.modeOf(text) === 'next-turn' &&
        texts.indexOf(text) < at &&
        !this.wasSentAhead(host, text, interrupt) &&
        !wasOpening(text),
    );
    if (ahead.length > 0) {
      this.report(`${host} ran the kept ${ahead.join()} ahead of the interrupt ${interrupt}`);
    }
  }

  /** "A message that is delivered with the `interrupt`, and was sent after a kept one, waits behind that one." */
  private checkLeft(host: string, texts: ReadonlyArray<string>, left: ReadonlyArray<string>): void {
    for (const text of texts.filter((each) => this.modeOf(each) === 'next-turn')) {
      const place = this.placeOf(text, host);
      const behind = place === undefined ? undefined : this.sendings[place]?.kept;
      const first = left.find((other) => this.modeOf(other) === 'next-turn' && behind?.has(other));
      if (first !== undefined) {
        this.report(`${host} ran ${text} ahead of ${first}, which was kept as it was sent`);
      }
    }
  }

  //#endregion
}

/**
 * Tell `checks` what each `interrupt` stops the opening of, as nothing on `record` says that, until
 * the function that this returns is called.
 */
export function watchOpenings(
  checks: DeliveryChecks,
  record: () => StoredRecord | undefined,
): () => void {
  const { abort } = SessionRunner.prototype;
  SessionRunner.prototype.abort = function (reason, options): Promise<void> {
    const { delivery, context } = this;
    const isOpening = this.getStatus().kind === 'generating' && context === undefined;
    const isNew = delivery?.resumeId === undefined && delivery?.executionId === undefined;
    if (options?.interrupt !== undefined && isOpening && isNew && delivery) {
      checks.stopOpening(options.interrupt, delivery, record());
    }
    return abort.call(this, reason, options);
  };
  return () => {
    SessionRunner.prototype.abort = abort;
  };
}

//#endregion
