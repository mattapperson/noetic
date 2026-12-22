/**
 * TLA-ts model of `HeldCalls.open`, `resolve` and `close` in `packages/core/src/runtime/held-calls.ts`.
 *
 * Verifies that CAS in `openOne()` ensures an accepted resolution is never overwritten
 * by a concurrent or stalled `open()` on shared storage, and that CAS in `closeOne()`
 * leaves a denial it settled as `spent`, never over a question asked since.
 */

type RecState = 'absent' | 'unanswered' | 'answered_allow' | 'answered_deny' | 'spent';

let stored: RecState = 'absent';
let ghostAnswer: 'none' | 'allow' | 'deny' = 'none';

let ghostOpen = false;

let p1Pc: 0 | 1 | 2 = 0;
let p1Seen: 'absent' | 'spent' = 'absent';
let p2Pc: 0 | 1 | 2 = 0;
let p2Seen: 'absent' | 'spent' = 'absent';
let closePc: 0 | 1 | 2 = 0;

export const p1Read = () => {
  if (p1Pc !== 0) {
    return;
  }
  if (stored === 'absent' || stored === 'spent') {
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
    stored = 'unanswered';
    ghostAnswer = 'none';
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
  if (stored === 'absent' || stored === 'spent') {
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
    stored = 'unanswered';
    ghostAnswer = 'none';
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

export const closeRead = () => {
  if (closePc !== 0 || stored !== 'answered_deny') {
    return;
  }
  closePc = 1;
};

export const closeWriteSpent = () => {
  if (closePc !== 1) {
    return;
  }
  if (stored === 'answered_deny') {
    stored = 'spent';
  }
  closePc = 2;
};

/** `forgetDenials()`: a person lets the path the call is in run again, so it is asked about anew. */
export const forgetDenial = () => {
  if (stored !== 'spent') {
    return;
  }
  stored = 'absent';
  ghostAnswer = 'none';
};

export const invAnswerNeverLost = () => {
  if (ghostAnswer === 'allow') {
    return stored === 'answered_allow';
  }
  if (ghostAnswer === 'deny') {
    return stored === 'answered_deny' || stored === 'spent';
  }
  return true;
};

export const invOpenQuestionNeverLost = () => !ghostOpen || stored === 'unanswered';

export const invSpentIsADenial = () => stored !== 'spent' || ghostAnswer === 'deny';
