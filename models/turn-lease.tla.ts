/**
 * TLA-ts model of `TurnLease` in `packages/core/src/runtime/durable/turn-lease.ts`.
 *
 * Verifies monotonic lease terms, mutual exclusion of live unexpired leases across
 * two competing holders, cancellation durability across renewals and releases, and that a
 * holder counts its lease as handed back only when nobody else had taken it. A `forget()` takes
 * the lease `onlyIfFree`: also one of its own holder that storage did not take back, but never
 * that of a turn that still runs, here or elsewhere.
 */

type Holder = 'none' | 'h1' | 'h2';

let stTerm = 0;
let stHolder: Holder = 'none';
let stHeldUntil = 0;
let stCancelled = false;

let now = 1;

let h1Active = false;
let h1Term = 0;
let h1HeldUntil = 0;
let h1Cancelled = false;
let h1Lost = false;
let h1RenewPc: 0 | 1 | 2 = 0;
let h1RenewNextUntil = 0;

let h2Active = false;
let h2Term = 0;
let h2HeldUntil = 0;
let h2Lost = false;

/** `wasReleased()` of the holder's last lease. */
let h1Released = false;
/** Another holder took the thread while h1 still counted on its lease. */
let ghostH1Taken = false;

/** A `forget()` in the process of h1 has the lease. */
let h1Forgets = false;
let h1ForgetTerm = 0;
/** That took the lease from a turn that still counted on it. */
let ghostForgetTookTurn = false;

let ghostCancelledSet = false;
let ghostMaxTerm = 0;

export const tick = () => {
  if (now >= 4) {
    return;
  }
  now += 1;
};

export const h1Take = () => {
  // A message that comes to the harness meanwhile waits until the forget is over.
  if (h1Active || h1Forgets || stTerm >= 3) {
    return;
  }
  if (stHolder !== 'none' && stHolder !== 'h1' && stHeldUntil > now) {
    return;
  }
  const nextTerm = stTerm + 1;
  const nextUntil = now + 2;
  stTerm = nextTerm;
  stHolder = 'h1';
  stHeldUntil = nextUntil;
  h1Active = true;
  h1Term = nextTerm;
  h1HeldUntil = nextUntil;
  h1Cancelled = stCancelled;
  h1Lost = false;
  h1Released = false;
  ghostH1Taken = false;
  if (nextTerm > ghostMaxTerm) {
    ghostMaxTerm = nextTerm;
  }
};

export const h2Take = () => {
  if (h2Active || stTerm >= 3) {
    return;
  }
  if (stHolder !== 'none' && stHolder !== 'h2' && stHeldUntil > now) {
    return;
  }
  const nextTerm = stTerm + 1;
  const nextUntil = now + 2;
  stTerm = nextTerm;
  stHolder = 'h2';
  stHeldUntil = nextUntil;
  h2Active = true;
  h2Term = nextTerm;
  h2HeldUntil = nextUntil;
  h2Lost = false;
  if (h1Active) {
    ghostH1Taken = true;
  }
  if (nextTerm > ghostMaxTerm) {
    ghostMaxTerm = nextTerm;
  }
};

export const cancelSpawnWrite = () => {
  if (stHolder === 'none' || stCancelled) {
    return;
  }
  stCancelled = true;
  ghostCancelledSet = true;
};

export const h1RenewStart = () => {
  if (!h1Active || h1Lost || h1RenewPc !== 0) {
    return;
  }
  h1RenewNextUntil = now + 2;
  h1RenewPc = 1;
};

export const h1RenewSwap = () => {
  if (h1RenewPc !== 1) {
    return;
  }
  const matches =
    stTerm === h1Term &&
    stHolder === 'h1' &&
    stHeldUntil === h1HeldUntil &&
    stCancelled === h1Cancelled;
  if (matches) {
    stHeldUntil = h1RenewNextUntil;
    h1HeldUntil = h1RenewNextUntil;
    h1RenewPc = 0;
  } else {
    h1RenewPc = 2;
  }
};

export const h1RenewFallback = () => {
  if (h1RenewPc !== 2) {
    return;
  }
  if (stTerm === h1Term && stHolder === 'h1') {
    h1HeldUntil = stHeldUntil;
    h1Cancelled = stCancelled;
    h1RenewPc = 0;
  } else {
    h1Lost = true;
    h1RenewPc = 0;
  }
};

export const h1Release = () => {
  if (!h1Active || h1Lost || h1RenewPc !== 0) {
    return;
  }
  if (stTerm === h1Term && stHolder === 'h1') {
    stHeldUntil = 0;
    h1Released = true;
  }
  h1Lost = true;
  h1Active = false;
};

/** Storage does not take the lease back: it stays there as this holder's, though no turn has it. */
export const h1ReleaseFails = () => {
  if (!h1Active || h1Lost || h1RenewPc !== 0) {
    return;
  }
  h1Lost = true;
  h1Active = false;
};

/** `TurnLease.take` with `onlyIfFree`. */
export const h1ForgetTake = () => {
  if (h1Forgets || stTerm >= 3) {
    return;
  }
  const isLeftOver = stHolder === 'h1' && !(h1Active && stTerm === h1Term);
  if (stHeldUntil > now && !isLeftOver) {
    return;
  }
  const isTurnLive =
    (h1Active && !h1Lost && h1HeldUntil > now) || (h2Active && !h2Lost && h2HeldUntil > now);
  if (isTurnLive) {
    ghostForgetTookTurn = true;
  }
  const nextTerm = stTerm + 1;
  stTerm = nextTerm;
  stHolder = 'h1';
  stHeldUntil = now + 2;
  h1Forgets = true;
  h1ForgetTerm = nextTerm;
  if (nextTerm > ghostMaxTerm) {
    ghostMaxTerm = nextTerm;
  }
};

export const h1ForgetEnd = () => {
  if (!h1Forgets) {
    return;
  }
  if (stTerm === h1ForgetTerm && stHolder === 'h1') {
    stHeldUntil = 0;
  }
  h1Forgets = false;
};

export const h2Release = () => {
  if (!h2Active || h2Lost) {
    return;
  }
  if (stTerm === h2Term && stHolder === 'h2') {
    stHeldUntil = 0;
  }
  h2Lost = true;
  h2Active = false;
};

export const invMonotonicTerm = () => stTerm >= ghostMaxTerm;

export const invNoSplitBrain = () => {
  const h1ThinksValid = h1Active && !h1Lost && h1HeldUntil > now;
  const h2ThinksValid = h2Active && !h2Lost && h2HeldUntil > now;
  return !(h1ThinksValid && h2ThinksValid);
};

export const invCancellationNotLost = () => !ghostCancelledSet || stCancelled;

export const invReleasedLeaseIsLost = () => {
  if (!h1Active || h1Lost) {
    return true;
  }
  return h1HeldUntil > 0;
};

export const invTakenLeaseIsNotReleased = () => !(h1Released && ghostH1Taken);

export const invForgetSparesTurns = () => !ghostForgetTookTurn;
