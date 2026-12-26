/**
 * TLA-ts model of what one tool's code asks a person in three calls that run at the same time under
 * one provider call id, held as `holdIdOf`, `HeldCalls.askedAgain` and `askHeld` in
 * `packages/core/src/runtime/held-calls.ts` have it.
 *
 * Each call's hold has a key of its own, so a person is asked about each, and an approval starts
 * the call it was given for and no other, whichever is answered first and also when the run stops
 * and goes on in between. Work that starts over asks under a new id: the answer it had is under
 * the old one, which no call has any more, so the model leaves it out.
 */

type Hold = 'absent' | 'asked' | 'approved' | 'refused';

let holdA: Hold = 'absent';
let holdB: Hold = 'absent';
let holdC: Hold = 'absent';
let startsA: 0 | 1 | 2 = 0;
let startsB: 0 | 1 | 2 = 0;
let startsC: 0 | 1 | 2 = 0;
/** Whether the run has come to the call since it last went on. */
let isReachedA = false;
let isReachedB = false;
let isReachedC = false;
/** Whether a person approved each call, of its latest question. */
let ghostApprovedA = false;
let ghostApprovedB = false;
let ghostApprovedC = false;

const isAnswered = (hold: Hold): boolean => hold === 'approved' || hold === 'refused';

/** The run comes to the call, and asks about it. */
export const comeToA = () => {
  if (startsA !== 0) {
    return;
  }
  isReachedA = true;
  if (holdA === 'absent') {
    holdA = 'asked';
    ghostApprovedA = false;
  }
};

export const comeToB = () => {
  if (startsB !== 0) {
    return;
  }
  isReachedB = true;
  if (holdB === 'absent') {
    holdB = 'asked';
    ghostApprovedB = false;
  }
};

export const comeToC = () => {
  if (startsC !== 0) {
    return;
  }
  isReachedC = true;
  if (holdC === 'absent') {
    holdC = 'asked';
    ghostApprovedC = false;
  }
};

export const answerA = (isApproved: boolean) => {
  if (holdA !== 'asked') {
    return;
  }
  holdA = isApproved ? 'approved' : 'refused';
  ghostApprovedA = isApproved;
};

export const answerB = (isApproved: boolean) => {
  if (holdB !== 'asked') {
    return;
  }
  holdB = isApproved ? 'approved' : 'refused';
  ghostApprovedB = isApproved;
};

export const answerC = (isApproved: boolean) => {
  if (holdC !== 'asked') {
    return;
  }
  holdC = isApproved ? 'approved' : 'refused';
  ghostApprovedC = isApproved;
};

/** The run finds the answer under the call's own key, and starts the tool once. */
export const startA = () => {
  if (!isReachedA || holdA !== 'approved' || startsA === 2) {
    return;
  }
  holdA = 'absent';
  startsA = startsA === 0 ? 1 : 2;
};

export const startB = () => {
  if (!isReachedB || holdB !== 'approved' || startsB === 2) {
    return;
  }
  holdB = 'absent';
  startsB = startsB === 0 ? 1 : 2;
};

export const startC = () => {
  if (!isReachedC || holdC !== 'approved' || startsC === 2) {
    return;
  }
  holdC = 'absent';
  startsC = startsC === 0 ? 1 : 2;
};

/** The turn parked, and goes on: the code runs again from its start. */
export const goOn = () => {
  isReachedA = false;
  isReachedB = false;
  isReachedC = false;
};

/** The turn goes on with other input for A's work: its model is asked again, under a new id. */
export const startOverA = () => {
  if (!isAnswered(holdA)) {
    return;
  }
  holdA = 'absent';
  isReachedA = false;
  isReachedB = false;
  isReachedC = false;
  ghostApprovedA = false;
};

/** One approval starts one call, and only the call it was given for. */
export const invEachStartIsApproved = () =>
  startsA < 2 &&
  startsB < 2 &&
  startsC < 2 &&
  (startsA === 0 || ghostApprovedA) &&
  (startsB === 0 || ghostApprovedB) &&
  (startsC === 0 || ghostApprovedC);

/** A call that the run came to, and that has not started, is asked about or has its answer. */
export const invEachCallIsAsked = () =>
  (!isReachedA || startsA !== 0 || holdA !== 'absent') &&
  (!isReachedB || startsB !== 0 || holdB !== 'absent') &&
  (!isReachedC || startsC !== 0 || holdC !== 'absent');
