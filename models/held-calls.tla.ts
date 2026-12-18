/**
 * TLA-ts model of `HeldCalls.open` vs `HeldCalls.resolve` in `packages/core/src/runtime/held-calls.ts`.
 *
 * Verifies that CAS in `openOne()` ensures an accepted resolution is never overwritten
 * by a concurrent or stalled `open()` on shared storage.
 */

type RecState = 'absent' | 'unanswered' | 'answered_allow' | 'answered_deny';

let stored: RecState = 'absent';
let ghostAnswer: 'none' | 'allow' | 'deny' = 'none';

let p1Pc: 0 | 1 | 2 = 0;
let p2Pc: 0 | 1 | 2 = 0;

export const p1Read = () => {
  if (p1Pc !== 0) {
    return;
  }
  if (stored === 'absent') {
    p1Pc = 1;
  } else {
    p1Pc = 2;
  }
};

export const p1WriteUnanswered = () => {
  if (p1Pc !== 1) {
    return;
  }
  if (stored === 'absent') {
    stored = 'unanswered';
    p1Pc = 2;
  } else {
    p1Pc = 0;
  }
};

export const p2Read = () => {
  if (p2Pc !== 0) {
    return;
  }
  if (stored === 'absent') {
    p2Pc = 1;
  } else {
    p2Pc = 2;
  }
};

export const p2WriteUnanswered = () => {
  if (p2Pc !== 1) {
    return;
  }
  if (stored === 'absent') {
    stored = 'unanswered';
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
};

export const invAnswerNeverLost = () => {
  if (ghostAnswer === 'allow') {
    return stored === 'answered_allow';
  }
  if (ghostAnswer === 'deny') {
    return stored === 'answered_deny';
  }
  return true;
};
