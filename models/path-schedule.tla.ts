/**
 * TLA-ts model of `runPaths` in `packages/core/src/interpreter/path-schedule.ts`,
 * in `settle` mode.
 *
 * Four paths: `a` stands alone, `d` depends on `c`, and `e` depends on `d`. Verifies that a
 * path runs only after its dependencies completed, that a failure skips its dependents and
 * nothing else, that no ready path waits beside a free slot, and that every path ends.
 */

type Path = 'a' | 'c' | 'd' | 'e';
type State = 'waiting' | 'running' | 'done' | 'failed' | 'skipped';

let limit: 0 | 1 | 2 = 0;
let a: State = 'waiting';
let c: State = 'waiting';
let d: State = 'waiting';
let e: State = 'waiting';

let ghostRanEarly = false;

const isRunning = (state: State) => state === 'running';
const isBad = (state: State) => state === 'failed' || state === 'skipped';
const running = () =>
  [
    a,
    c,
    d,
    e,
  ].filter(isRunning).length;
const hasSlot = () => running() < limit;

/** `skipBlocked`: skip what is behind a failure. */
const skipBlocked = () => {
  if (d === 'waiting' && isBad(c)) {
    d = 'skipped';
  }
  if (e === 'waiting' && isBad(d)) {
    e = 'skipped';
  }
};

const noteEarlyRuns = () => {
  if ((isRunning(d) && c !== 'done') || (isRunning(e) && d !== 'done')) {
    ghostRanEarly = true;
  }
};

/** `startReady`: skip what is behind a failure, then start ready paths in order. */
const startReady = () => {
  skipBlocked();
  if (a === 'waiting' && hasSlot()) {
    a = 'running';
  }
  if (c === 'waiting' && hasSlot()) {
    c = 'running';
  }
  if (d === 'waiting' && c === 'done' && hasSlot()) {
    d = 'running';
  }
  if (e === 'waiting' && d === 'done' && hasSlot()) {
    e = 'running';
  }
  noteEarlyRuns();
};

export const begin = (concurrency: 1 | 2) => {
  if (limit !== 0) {
    return;
  }
  limit = concurrency;
  startReady();
};

/** A path returns or throws: its dependents start or are skipped. */
export const endPath = (path: Path, outcome: 'done' | 'failed') => {
  if (path === 'a' && a === 'running') {
    a = outcome;
    startReady();
  }
  if (path === 'c' && c === 'running') {
    c = outcome;
    startReady();
  }
  if (path === 'd' && d === 'running') {
    d = outcome;
    startReady();
  }
  if (path === 'e' && e === 'running') {
    e = outcome;
    startReady();
  }
};

const hasReadyPath = () =>
  a === 'waiting' ||
  c === 'waiting' ||
  (d === 'waiting' && c === 'done') ||
  (e === 'waiting' && d === 'done');

export const invConcurrency = () => limit === 0 || running() <= limit;

export const invDependenciesFirst = () => !ghostRanEarly;

export const invSkipsOnlyDependents = () =>
  a !== 'skipped' &&
  c !== 'skipped' &&
  (d !== 'skipped' || c === 'failed') &&
  (e !== 'skipped' || c === 'failed' || d === 'failed');

export const invNoReadyPathBesideFreeSlot = () => limit === 0 || !hasSlot() || !hasReadyPath();

/** The run ends only once every path has an outcome. */
export const invNothingLeftBehind = () =>
  limit === 0 ||
  running() > 0 ||
  ![
    a,
    c,
    d,
    e,
  ].includes('waiting');
