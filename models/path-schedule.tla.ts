/**
 * TLA-ts model of `runPaths` in `packages/core/src/interpreter/path-schedule.ts`,
 * in `settle` mode.
 *
 * Four paths: `a` stands alone, `d` depends on `c`, and `e` depends on `d`. A run that resumes
 * may find `c` and `d` started, whose places it keeps. A path that only waits for a person gives
 * its place away and takes one again. Verifies that a path runs only after its dependencies
 * completed, that a failure skips its dependents and nothing else, that no ready path waits
 * beside a free place nobody is coming for, and that every path ends.
 */

type Path = 'a' | 'c' | 'd' | 'e';
type State = 'waiting' | 'running' | 'held' | 'returning' | 'done' | 'failed' | 'skipped';

let limit: 0 | 1 | 2 = 0;
/** An earlier run had started `c` and `d`. */
let resumed = false;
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

/** `reserved`: the places kept for started paths that wait, unless what they wait for may take long. */
const isComing = () => d === 'waiting' && (c === 'waiting' || c === 'running' || c === 'done');
const reserved = () => (resumed ? (c === 'waiting' ? 1 : 0) + (isComing() ? 1 : 0) : 0);
const hasRoom = () => running() + reserved() < limit;
const isReady = (state: State) => state === 'waiting' || state === 'returning';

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

/** `goOn`: the paths an earlier run had started come before any other. */
const goOn = () => {
  if (resumed && c === 'waiting' && hasSlot()) {
    c = 'running';
  }
  if (resumed && d === 'waiting' && c === 'done' && hasSlot()) {
    d = 'running';
  }
};

/** `startReady`: skip what is behind a failure, then start ready paths in order. */
const startReady = () => {
  skipBlocked();
  goOn();
  if (isReady(a) && hasRoom()) {
    a = 'running';
  }
  if (isReady(c) && hasRoom()) {
    c = 'running';
  }
  if (isReady(d) && c === 'done' && hasRoom()) {
    d = 'running';
  }
  if (e === 'waiting' && d === 'done' && hasRoom()) {
    e = 'running';
  }
  noteEarlyRuns();
};

export const begin = (concurrency: 1 | 2, isResumed: boolean) => {
  if (limit !== 0) {
    return;
  }
  limit = concurrency;
  resumed = isResumed;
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

/** `slot.give`: the path failed, and waits for a person. */
export const hold = (path: 'a' | 'c' | 'd') => {
  if (path === 'a' && a === 'running') {
    a = 'held';
    startReady();
  }
  if (path === 'c' && c === 'running') {
    c = 'held';
    startReady();
  }
  if (path === 'd' && d === 'running') {
    d = 'held';
    startReady();
  }
};

/** `slot.take`: the path is to run again. */
export const goBack = (path: 'a' | 'c' | 'd') => {
  if (path === 'a' && a === 'held') {
    a = 'returning';
    startReady();
  }
  if (path === 'c' && c === 'held') {
    c = 'returning';
    startReady();
  }
  if (path === 'd' && d === 'held') {
    d = 'returning';
    startReady();
  }
};

const hasReadyPath = () =>
  isReady(a) || isReady(c) || (isReady(d) && c === 'done') || (e === 'waiting' && d === 'done');

export const invConcurrency = () => limit === 0 || running() <= limit;

export const invDependenciesFirst = () => !ghostRanEarly;

export const invSkipsOnlyDependents = () =>
  a !== 'skipped' &&
  c !== 'skipped' &&
  (d !== 'skipped' || c === 'failed') &&
  (e !== 'skipped' || c === 'failed' || d === 'failed');

export const invNoReadyPathBesideFreeSlot = () => limit === 0 || !hasRoom() || !hasReadyPath();

/** A place is kept only while what it is kept for is on its way. */
export const invKeptPlacesAreTaken = () => limit === 0 || reserved() === 0 || running() > 0;

/** The run ends only once every path has an outcome. */
export const invNothingLeftBehind = () =>
  limit === 0 ||
  running() > 0 ||
  [
    a,
    c,
    d,
  ].includes('held') ||
  ![
    a,
    c,
    d,
    e,
  ].some((state) => state === 'waiting' || state === 'returning');
