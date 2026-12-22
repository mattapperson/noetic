/**
 * TLA-ts model of `HeldCalls.take` in `packages/core/src/runtime/held-calls.ts`: the mark a run
 * leaves on an answer whose record is kept: one it read (`holdAndWait` with `keepAnswer`), or one
 * it found when it took the execution up (`acknowledge`).
 *
 * A marked answer no longer counts as one to wake a parked run for, so the mark must only ever
 * land on the answer the run read. Verifies that comparing the question and CAS in `take()` keep a
 * stalled mark off a question asked again under the same id, answered or not.
 */

type RecState = 'absent' | 'asked' | 'answered' | 'taken';

let stored: RecState = 'absent';
/** Which question the record holds: closing it and asking again makes another. */
let question: 0 | 1 | 2 = 0;

let takePc: 0 | 1 = 0;
let takeSaw: 0 | 1 | 2 = 0;
/** The last question whose answer the run read or found. */
let ghostRead: 0 | 1 | 2 = 0;

export const ask = () => {
  if (stored !== 'absent' || question === 2) {
    return;
  }
  stored = 'asked';
  question = question === 0 ? 1 : 2;
};

export const resolveCall = () => {
  if (stored !== 'asked') {
    return;
  }
  stored = 'answered';
};

export const takeRead = () => {
  if (takePc !== 0 || stored !== 'answered') {
    return;
  }
  takeSaw = question;
  ghostRead = question;
  takePc = 1;
};

export const takeWrite = () => {
  if (takePc !== 1) {
    return;
  }
  if (stored === 'answered' && takeSaw === question) {
    stored = 'taken';
  }
  takePc = 0;
};

export const closeCall = () => {
  if (stored === 'absent') {
    return;
  }
  stored = 'absent';
};

export const invOnlyAReadAnswerIsTaken = () => stored !== 'taken' || ghostRead === question;
