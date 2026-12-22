/**
 * TLA-ts model of an open graph (`inParallel` with `onFailure: 'hold'`):
 * `packages/core/src/interpreter/parallel-open.ts` over the records of
 * `packages/core/src/runtime/path-records.ts`.
 *
 * Path `b` depends on path `a`. One process runs the graph at a time; people decide from
 * anywhere, at any moment, and the process parks, dies and comes back. Verifies that no
 * accepted decision is lost, that `b` starts at most once per run of it and never once it
 * was withdrawn or before `a` is done, and that the turn cannot rest on news nobody will
 * wake it for.
 *
 * Every process here runs a flow with both paths. One whose flow lacks a path leaves its
 * record alone, and the turn it parks is due again within a minute while that path could go
 * on (`isLeftUndone`), which this model does not cover. A path whose result cannot be stored
 * ends `held`.
 */

type State = 'pending' | 'running' | 'held' | 'done' | 'failed' | 'withdrawn' | 'skipped';

/** The stored records. */
let a: State = 'pending';
let b: State = 'pending';
let aNews = false;
let bNews = false;

/** What the process that runs the graph has seen of them, `gone` when there is none. */
let process: 'gone' | 'live' | 'resting' | 'parked' = 'live';
let aSeen: State = 'pending';
let bSeen: State = 'pending';

/** The turn's own record: parked, and whether something is set to wake it. */
let parked = false;
let wakeSet = false;
/** A sender whose decision landed, and who has not been told so yet: it sends it again if it never is. */
let accepting = false;

let over = false;

let ghostA: 'none' | 'output' | 'deny' = 'none';
let ghostB: 'none' | 'output' | 'deny' = 'none';
let ghostRuns: 0 | 1 | 2 = 0;
let ghostRanWithdrawn = false;
let ghostRanEarly = false;

const isLive = () => process === 'live' && !over;

/** Path `a` starts: a compare-and-set that loses to a decision. */
export const startA = () => {
  if (isLive() && aSeen === 'pending' && a === 'pending') {
    a = 'running';
    aSeen = 'running';
  }
};

export const endA = (outcome: 'done' | 'held') => {
  if (isLive() && aSeen === 'running' && a === 'running') {
    a = outcome;
    aSeen = outcome;
  }
};

/** Path `b` starts once the process has seen `a` done. */
export const startB = () => {
  if (!isLive() || aSeen !== 'done' || bSeen !== 'pending' || b !== 'pending') {
    return;
  }
  b = 'running';
  bSeen = 'running';
  bNews = false;
  if (ghostRuns < 2) {
    ghostRuns = ghostRuns === 0 ? 1 : 2;
  }
  if (ghostB === 'deny') {
    ghostRanWithdrawn = true;
  }
  if (a !== 'done') {
    ghostRanEarly = true;
  }
};

export const endB = () => {
  if (isLive() && bSeen === 'running' && b === 'running') {
    b = 'done';
    bSeen = 'done';
  }
};

/** A person decides on `a`, which has failed. */
export const decideA = (decision: 'output' | 'allow' | 'deny') => {
  if (over || accepting || a !== 'held') {
    return;
  }
  if (decision === 'output') {
    a = 'done';
    ghostA = 'output';
  }
  if (decision === 'allow') {
    a = 'pending';
  }
  if (decision === 'deny') {
    a = 'failed';
    ghostA = 'deny';
  }
  aNews = true;
  accepting = true;
};

/** A person decides on `b`, which has not started. */
export const decideB = (decision: 'output' | 'deny') => {
  if (over || accepting || b !== 'pending') {
    return;
  }
  b = decision === 'output' ? 'done' : 'withdrawn';
  ghostB = decision;
  bNews = true;
  accepting = true;
};

/** `markAnswered`, then the sender is told: from here on nobody sends the decision again. */
export const accept = () => {
  if (!accepting) {
    return;
  }
  if (process !== 'live' && (aNews || bNews)) {
    wakeSet = true;
  }
  accepting = false;
};

/** `takeDecisions`: under a parking hold, so a turn at rest leaves the news for its wake. */
export const takeNews = () => {
  if (!isLive()) {
    return;
  }
  if (aNews) {
    aNews = false;
    aSeen = a;
  }
  if (bNews) {
    bNews = false;
    bSeen = b;
  }
};

/** Nothing runs and `a` waits for a person: the context is aborted, which stops `takeNews`. */
export const rest = () => {
  if (isLive() && aSeen === 'held' && bSeen !== 'running') {
    process = 'resting';
  }
};

/** The park is stored, with whether there is news by now. */
export const park = () => {
  if (process === 'resting') {
    parked = true;
    wakeSet ||= aNews || bNews;
    process = 'parked';
  }
};

/** The lease is handed back and the process looks for news once more: `wakeIfAnswered`. */
export const lookAgain = () => {
  if (process === 'parked') {
    wakeSet ||= aNews || bNews;
    process = 'gone';
  }
};

/** The process dies. Its lease runs out, so a turn that was not parked is picked up as cut off. */
export const die = () => {
  if (process !== 'gone' && !over) {
    process = 'gone';
  }
};

/** Another process takes the turn up, for its mark or the news itself, and goes by what is stored. */
export const comeUp = () => {
  if (process === 'gone' && !over && (!parked || wakeSet || aNews || bNews)) {
    process = 'live';
    parked = false;
    wakeSet = false;
    aNews = false;
    bNews = false;
    aSeen = a;
    // A path that was running replays from the ledger, or runs again.
    bSeen = b;
  }
};

/**
 * Nothing is left to run: `b`, behind a failure, is skipped unless it was decided after all.
 * One step here, as the code takes no news while it closes the graph (`isClosing`).
 */
export const close = () => {
  if (!isLive() || aSeen === 'running' || aSeen === 'held' || aSeen === 'pending') {
    return;
  }
  if (bSeen === 'pending') {
    if (aSeen === 'done') {
      return;
    }
    if (b === 'pending') {
      b = 'skipped';
      bSeen = 'skipped';
    } else {
      bSeen = b;
      bNews = false;
    }
  }
  if (bSeen !== 'running') {
    over = true;
  }
};

export const invDecisionsKept = () =>
  (ghostA !== 'output' || a === 'done') &&
  (ghostA !== 'deny' || a === 'failed') &&
  (ghostB !== 'output' || b === 'done') &&
  (ghostB !== 'deny' || b === 'withdrawn');

/** The graph ends on what the records say. */
export const invOverIsWhatWasDecided = () => !over || (aSeen === a && bSeen === b);

export const invWithdrawnNeverRuns = () => !ghostRanWithdrawn;

export const invDependenciesFirst = () => !ghostRanEarly;

export const invStartsOnce = () => ghostRuns < 2;

/** A parked turn with news is woken, or its sender is still there to send it again. */
export const invNewsWakes = () => !parked || !(aNews || bNews) || wakeSet || accepting;
