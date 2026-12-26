/**
 * TLA-ts model of `HeldCalls.open`, `resolve` and `close` in `packages/core/src/runtime/held-calls.ts`.
 *
 * Verifies that CAS in `openOne()` ensures an accepted resolution is never overwritten
 * by a concurrent or stalled `open()` on shared storage, and that CAS in `closeOne()`
 * leaves a denial it settled as `spent`, never over a question asked since. A call that nobody
 * answered is marked `closed` before it is deleted, so an answer is then refused. Any other
 * answered call is deleted without a mark, as an answer never changes; the run notes it first
 * (`recordTaking`). So none is accepted and then missing. A steer that skips a call closes it only
 * while nobody has answered it, and leaves an answer that lands first for the run to act on. It does
 * not delete the call, so a host that comes after still knows that it never ran. Only the run that
 * closes a call holds it again, one change at a time (`exclusive()`), so an `open()` waits for the
 * delete, and writes a new question over a call that was skipped.
 *
 * What a question was answered stays with the call's id (`answersIn`), so a decision that is
 * delivered again, with or without its `questionId`, never answers a question asked since.
 */

type RecState = 'absent' | 'unanswered' | 'answered_allow' | 'answered_deny' | 'spent' | 'closed';

let stored: RecState = 'absent';
let ghostAnswer: 'none' | 'allow' | 'deny' = 'none';

let ghostOpen = false;

let p1Pc: 0 | 1 | 2 = 0;
let p1Seen: 'absent' | 'spent' | 'closed' = 'absent';
let p2Pc: 0 | 1 | 2 = 0;
let p2Seen: 'absent' | 'spent' | 'closed' = 'absent';
let closePc: 0 | 1 | 2 | 3 = 0;
let closeSeen: RecState = 'absent';
/** The run closes the call because a steer skips it. */
let closeSkips = false;
/** The run put the answer's name on the turn's record. */
let ghostNoted = false;
/** The answers that the record, or what is left of it, says earlier questions were given. */
let earlierAllow = false;
let earlierDeny = false;
/** The answers that earlier questions were given: a copy of each can come at any time. */
let ghostPastAllow = false;
let ghostPastDeny = false;
/** A copy answered a question that nobody was asked. */
let ghostCopyTaken = false;

export const p1Read = () => {
  if (p1Pc !== 0) {
    return;
  }
  if (stored === 'absent' || stored === 'spent' || (stored === 'closed' && closePc === 3)) {
    p1Seen = stored;
    p1Pc = 1;
  } else {
    p1Pc = 2;
  }
};

export const p1WriteUnanswered = () => {
  if (p1Pc !== 1) {
    return;
  }
  if (stored === p1Seen) {
    earlierDeny = earlierDeny || stored === 'spent';
    ghostPastAllow = ghostPastAllow || ghostAnswer === 'allow';
    ghostPastDeny = ghostPastDeny || ghostAnswer === 'deny';
    stored = 'unanswered';
    ghostAnswer = 'none';
    ghostNoted = false;
    ghostOpen = true;
    p1Pc = 2;
  } else {
    p1Pc = 0;
  }
};

export const p2Read = () => {
  if (p2Pc !== 0) {
    return;
  }
  if (stored === 'absent' || stored === 'spent' || (stored === 'closed' && closePc === 3)) {
    p2Seen = stored;
    p2Pc = 1;
  } else {
    p2Pc = 2;
  }
};

export const p2WriteUnanswered = () => {
  if (p2Pc !== 1) {
    return;
  }
  if (stored === p2Seen) {
    earlierDeny = earlierDeny || stored === 'spent';
    ghostPastAllow = ghostPastAllow || ghostAnswer === 'allow';
    ghostPastDeny = ghostPastDeny || ghostAnswer === 'deny';
    stored = 'unanswered';
    ghostAnswer = 'none';
    ghostNoted = false;
    ghostOpen = true;
    p2Pc = 2;
  } else {
    p2Pc = 0;
  }
};

export const resolveCall = (decision: 'allow' | 'deny') => {
  if (stored !== 'unanswered') {
    return;
  }
  stored = decision === 'allow' ? 'answered_allow' : 'answered_deny';
  ghostAnswer = decision;
  ghostOpen = false;
};

/**
 * A decision about an earlier question comes again. One that `names` its question is for no other,
 * and one that names none is refused when it repeats an earlier answer.
 */
export const copyOfAllow = (names: boolean) => {
  if (!ghostPastAllow || stored !== 'unanswered' || names || earlierAllow) {
    return;
  }
  stored = 'answered_allow';
  ghostAnswer = 'allow';
  ghostOpen = false;
  ghostCopyTaken = true;
};

export const copyOfDeny = (names: boolean) => {
  if (!ghostPastDeny || stored !== 'unanswered' || names || earlierDeny) {
    return;
  }
  stored = 'answered_deny';
  ghostAnswer = 'deny';
  ghostOpen = false;
  ghostCopyTaken = true;
};

/**
 * The run reads the call, and notes an answer that is there. One that `skips` the call for a steer
 * acts on no answer, so it leaves an answered call as it is.
 */
export const closeRead = (skips: boolean) => {
  if (closePc !== 0 || stored === 'absent' || stored === 'spent') {
    return;
  }
  if (skips && stored !== 'unanswered') {
    return;
  }
  closeSeen = stored;
  closeSkips = skips;
  ghostNoted = !skips && stored !== 'unanswered';
  closePc = 1;
};

/**
 * The mark is a compare-and-set: an answer that wins has the call read again. An answered call
 * gets none, unless it is a denial to keep.
 */
export const closeMark = (keepsDenial: boolean) => {
  if (closePc !== 1) {
    return;
  }
  if (closeSeen === 'answered_allow' || (closeSeen === 'answered_deny' && !keepsDenial)) {
    closePc = 2;
    return;
  }
  if (stored !== closeSeen) {
    closePc = 0;
    return;
  }
  ghostOpen = false;
  stored = closeSeen === 'answered_deny' ? 'spent' : 'closed';
  closePc = stored === 'spent' || closeSkips ? 3 : 2;
};

export const closeDelete = () => {
  if (closePc !== 2) {
    return;
  }
  earlierAllow = earlierAllow || stored === 'answered_allow';
  earlierDeny = earlierDeny || stored === 'answered_deny';
  stored = 'absent';
  closePc = 3;
};

/** `forgetDenials()`: a person lets the path the call is in run again, so it is asked about anew. */
export const forgetDenial = () => {
  if (stored !== 'spent') {
    return;
  }
  earlierDeny = true;
  ghostPastDeny = true;
  stored = 'absent';
  ghostAnswer = 'none';
};

export const invAnswerNeverLost = () => {
  if (ghostNoted) {
    return true;
  }
  if (ghostAnswer === 'allow') {
    return stored === 'answered_allow';
  }
  if (ghostAnswer === 'deny') {
    return stored === 'answered_deny' || stored === 'spent';
  }
  return true;
};

export const invOpenQuestionNeverLost = () => !ghostOpen || stored === 'unanswered';

/** Nobody had answered it: it never ran. */
export const invClosedHasNoAnswer = () => stored !== 'closed' || ghostAnswer === 'none';

/** Storage says so of a call that was skipped, unless it was asked about again since. */
export const invSkippedIsKnown = () => !closeSkips || closePc !== 3 || stored !== 'absent';

export const invSpentIsADenial = () => stored !== 'spent' || ghostAnswer === 'deny';

export const invCopyAnswersNothing = () => !ghostCopyTaken;
