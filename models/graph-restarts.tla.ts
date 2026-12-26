/**
 * TLA-ts model of a change to an open graph whose turn starts over meanwhile (`GraphRecords` in
 * `packages/core/src/runtime/graph-records.ts`): its record is cleared, and the turn makes a
 * new one. What a change writes names the record it was made to.
 *
 * One addition, which a slow process carries out for the old record, and which is sent again to
 * the new one. Its path and its key are written alike, so one record stands for both. A host that
 * starts the turn over may stall as well, and lose the turn to the next one. Each may stop
 * between any two steps, also between its last read and the write or the clearing that goes by
 * it. Verifies that the new graph keeps its record and the addition that was made to it, and that
 * nothing is left once the turn is over.
 */

/** `cleared` is what takes the place of a record: it counts as none, and is still to be deleted. */
type Tag = 'none' | 'old' | 'new' | 'cleared';

/** The graph's record. */
let graph: Tag = 'old';
/** What the change wrote, by the record it was made to. */
let made: Tag = 'none';

let slow: 'idle' | 'checked' | 'written' | 'taking' | 'taken' = 'idle';
let slowSaw: Tag = 'none';

/** The host that starts the turn over first: what it read while it still had the lease. */
let first: 'idle' | 'graph' | 'made' = 'idle';
let firstSaw: Tag = 'none';

/** The next host's: it takes the lease, clears, runs the turn, and deletes what is left of it. */
let next: 'idle' | 'leased' | 'open' | 'over' | 'swept' = 'idle';

let ghostAsked = false;

/**
 * One step of the slow process. It reads what is there, and may write over that only in the time
 * of its own record. What it wrote too late it takes back, if that is still what it reads there,
 * and deletes what is there once the turn is over. Every other write is a compare-and-set.
 */
export const slowGoesOn = () => {
  if (
    slow === 'idle' &&
    (graph === 'old' || made === 'none' || made === 'cleared') &&
    next !== 'swept'
  ) {
    slowSaw = made;
    slow = 'checked';
  } else if (slow === 'checked') {
    slow = made === slowSaw ? 'written' : 'idle';
    made = made === slowSaw ? 'old' : made;
  } else if (slow === 'written') {
    slow = graph !== 'old' && made === 'old' ? 'taking' : 'taken';
  } else if (slow === 'taking') {
    made = made === 'old' ? 'cleared' : made;
    slow = 'taken';
  } else if (slow === 'taken') {
    made = next === 'over' || next === 'swept' ? 'none' : made;
    slow = 'idle';
  }
};

/** Reads the graph's record or what was made to it, then checks its lease, then clears that. */
export const firstStartsOver = () => {
  if (first === 'graph') {
    graph = graph === firstSaw ? 'cleared' : graph;
    first = 'idle';
  } else if (first === 'made') {
    made = made === firstSaw ? 'cleared' : made;
    first = 'idle';
  } else if (next === 'idle' && (graph === 'old' || made === 'old')) {
    first = graph === 'old' ? 'graph' : 'made';
    firstSaw = 'old';
  }
};

/** The next host does the same with the lease, and has the turn until it ends. */
export const nextGoesOn = () => {
  if (next === 'idle') {
    next = 'leased';
  } else if (next === 'leased') {
    graph = 'new';
    made = 'cleared';
    next = 'open';
  } else if (next === 'open') {
    next = 'over';
  } else if (next === 'over') {
    graph = 'none';
    made = 'none';
    next = 'swept';
  }
};

/** The addition is sent to the new graph: a duplicate only of one that was made to it. */
export const addsAgain = () => {
  if (next === 'open' && made !== 'new') {
    made = 'new';
    ghostAsked = true;
  }
};

export const invNewIsKept = () =>
  next !== 'open' || (graph === 'new' && (!ghostAsked || made === 'new'));

export const invNothingIsLeft = () =>
  next !== 'swept' || slow !== 'idle' || (graph === 'none' && made === 'none');
