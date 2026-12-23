/**
 * TLA-ts model of a change to an open graph (`GraphRecords` in
 * `packages/core/src/runtime/graph-records.ts`): it is made by one compare-and-set on the
 * graph's record, then carried out in several writes by whoever finds it there.
 *
 * One addition of one path, which runs and is then dropped, and two processes that carry
 * changes out: each may stop between any two writes, for good or until long after the other
 * went on. Verifies that the path runs once, that the addition's key and the dropped path's
 * id stay taken, and that a process that comes late leaves nothing behind.
 */

type Change = 'none' | 'add' | 'drop';
type Step = 'idle' | 'first' | 'second' | 'commit' | 'stray';

/** The graph's record: the change that is made and not taken off it yet. */
let pending: Change = 'none';
/** The turn ended the graph, and deleted all of its records. */
let over = false;

/** The path's own record, the addition's key and the mark of a dropped path. */
let path: 'none' | 'pending' | 'done' = 'none';
let key = false;
let mark = false;

let p1Pc: Step = 'idle';
let p1Change: Change = 'none';
let p2Pc: Step = 'idle';
let p2Change: Change = 'none';

/** The turn's process: it reads the paths, then the marks, then starts what is left. */
let runner: 'idle' | 'read' | 'adopted' = 'idle';

let ghostAdded = false;
let ghostDropped = false;
let ghostRuns: 0 | 1 | 2 = 0;

/** A sender adds the path, once the key and the id are free. */
export const add = () => {
  if (!over && pending === 'none' && !key && !mark && path === 'none') {
    pending = 'add';
    ghostAdded = true;
  }
};

/** A sender drops the path, which has ended. */
export const drop = () => {
  if (!over && pending === 'none' && !mark && path === 'done') {
    pending = 'drop';
    ghostDropped = true;
  }
};

/** Process p1 comes upon the change. */
export const p1Finds = () => {
  if (p1Pc === 'idle' && !over && pending !== 'none') {
    p1Change = pending;
    p1Pc = 'first';
  }
};

/** An addition writes the path unless it is there; a drop marks the path first. */
export const p1WritesFirst = () => {
  if (p1Pc !== 'first') {
    return;
  }
  if (p1Change === 'drop') {
    mark = true;
  } else if (path === 'none') {
    path = 'pending';
  }
  p1Pc = 'second';
};

export const p1WritesSecond = () => {
  if (p1Pc !== 'second') {
    return;
  }
  if (p1Change === 'drop') {
    path = 'none';
  } else {
    key = true;
  }
  p1Pc = 'commit';
};

/** Takes the change off the record, unless someone else did. */
export const p1Commits = () => {
  if (p1Pc === 'commit') {
    p1Pc = !over && pending === p1Change ? 'idle' : 'stray';
    pending = over || pending === p1Change ? 'none' : pending;
  }
};

/** What was written too late is deleted again. */
export const p1RemovesStrays = () => {
  if (p1Pc !== 'stray') {
    return;
  }
  if (over || mark) {
    path = 'none';
  }
  if (over) {
    key = false;
    mark = false;
  }
  p1Pc = 'idle';
};

/** Process p2 comes upon the change. */
export const p2Finds = () => {
  if (p2Pc === 'idle' && !over && pending !== 'none') {
    p2Change = pending;
    p2Pc = 'first';
  }
};

/** An addition writes the path unless it is there; a drop marks the path first. */
export const p2WritesFirst = () => {
  if (p2Pc !== 'first') {
    return;
  }
  if (p2Change === 'drop') {
    mark = true;
  } else if (path === 'none') {
    path = 'pending';
  }
  p2Pc = 'second';
};

export const p2WritesSecond = () => {
  if (p2Pc !== 'second') {
    return;
  }
  if (p2Change === 'drop') {
    path = 'none';
  } else {
    key = true;
  }
  p2Pc = 'commit';
};

/** Takes the change off the record, unless someone else did. */
export const p2Commits = () => {
  if (p2Pc === 'commit') {
    p2Pc = !over && pending === p2Change ? 'idle' : 'stray';
    pending = over || pending === p2Change ? 'none' : pending;
  }
};

/** What was written too late is deleted again. */
export const p2RemovesStrays = () => {
  if (p2Pc !== 'stray') {
    return;
  }
  if (over || mark) {
    path = 'none';
  }
  if (over) {
    key = false;
    mark = false;
  }
  p2Pc = 'idle';
};

/** The turn's process reads the paths, then the marks, then starts what is left. */
export const runnerReads = () => {
  if (runner === 'idle' && !over && path === 'pending') {
    runner = 'read';
  }
};

export const runnerChecks = () => {
  if (runner === 'read') {
    runner = mark ? 'idle' : 'adopted';
  }
};

/** Starts and completes the path: a compare-and-set on its record. */
export const runnerRuns = () => {
  if (runner !== 'adopted') {
    return;
  }
  if (!over && path === 'pending') {
    path = 'done';
    ghostRuns = ghostRuns === 0 ? 1 : 2;
  }
  runner = 'idle';
};

/** Another process takes the turn up. */
export const runnerRestarts = () => {
  runner = 'idle';
};

/** The graph was closed and every path has ended. A closed graph has no addition to carry out. */
export const end = () => {
  if (!over && ghostAdded && pending !== 'add' && path !== 'pending') {
    over = true;
    pending = 'none';
    path = 'none';
    key = false;
    mark = false;
  }
};

export const invRunsOnce = () => ghostRuns < 2;

/** The same addition again is told apart from a new one, and a dropped id from a free one. */
export const invKeyAndIdStayTaken = () =>
  over ||
  ((!ghostAdded || key || pending === 'add') && (!ghostDropped || mark || pending === 'drop'));

/** Nothing is left of a dropped path, or of a graph that is over. */
export const invNothingIsLeft = () =>
  p1Pc !== 'idle' ||
  p2Pc !== 'idle' ||
  (!(mark && path !== 'none') && !(over && (path !== 'none' || key || mark))) ||
  pending !== 'none';
