/**
 * TLA-ts model of open-graph compaction and post-compaction ID/key reuse (`GraphRecords` in
 * `packages/core/src/runtime/graph-records.ts` and `packages/core/src/runtime/graph-compaction.ts`).
 *
 * Models the harder `swap`-only case (where `make()` checks `isPending` and `swap` in two
 * non-atomic steps, so a stalled worker can resurrect a compacted gen-1 record even after
 * compaction finished!), alongside:
 * - Two dynamic generations (gen 1 -> dropped -> compacted -> gen 2 reusing the same ID and key)
 * - A statically declared path that is dropped and must NEVER lose its tombstone to compaction
 *   or `removeCompactedStrays`
 * - Runner leftover cleanup (`nonce`-checked `clearPaths`) running concurrently with compaction
 *   and gen-2 reuse
 * - Revision-based read-side filtering (`compactedGen`) and `make()` overwriting compacted records
 *
 * Verifies:
 * - Neither generation ever executes more than once (`invRunsOncePerGen`).
 * - A stale `drop` or stale leftover cleanup from gen 1 never destroys gen 2's live path
 *   (`invGen2NeverDestroyed`).
 * - A dropped statically declared path never loses its tombstone (`invDeclaredTombstoneKept`).
 * - Once quiescent after compaction, gen 1 leaves zero active (non-compacted) marks blocking reuse
 *   (`invNoBlockingGen1AfterCompact`).
 */

type OpKind = 'none' | 'add' | 'drop' | 'dropDeclared' | 'compact' | 'compactStray';
type Gen = 0 | 1 | 2;
type Step = 'idle' | 'checked' | 'first' | 'second' | 'commit' | 'stray';

/** The graph's record: active pending op, its generation, and compacted watermark. */
let pendingKind: OpKind = 'none';
let pendingGen: Gen = 0;
let pendingId: 0 | 1 | 2 | 3 | 4 | 5 | 6 = 0;
let compactedGen: Gen = 0;
/** Pending leftover nonce captured when gen 1 dropped. */
let leftoverGen: Gen = 0;

/** Storage records for the dynamic path, tagged with the generation that wrote them (0 = absent). */
let pathGen: Gen = 0;
let pathState: 'none' | 'pending' | 'done' | 'cleared' = 'none';
let keyGen: Gen = 0;
let markGen: Gen = 0;
/** Tombstone for a statically declared path (once dropped, must stay true forever). */
let declaredDropped = false;
let declaredMark = false;

/** Two concurrent workers carrying out pending ops (non-atomic `checked` -> `first` models swap-only stalls). */
let p1Pc: Step = 'idle';
let p1Kind: OpKind = 'none';
let p1Gen: Gen = 0;
let p1Id: 0 | 1 | 2 | 3 | 4 | 5 | 6 = 0;

let p2Pc: Step = 'idle';
let p2Kind: OpKind = 'none';
let p2Gen: Gen = 0;
let p2Id: 0 | 1 | 2 | 3 | 4 | 5 | 6 = 0;

/** Runner holding a stale leftover reference (models concurrent `adopt` -> `clearPaths` with `nonce`). */
let runnerLeftoverGen: Gen = 0;

/** Ghost counters. */
let gen1Added = false;
let gen1Dropped = false;
let gen2Added = false;
let postGen2Compacted = false;
let gen1Runs: 0 | 1 | 2 = 0;
let gen2Runs: 0 | 1 | 2 = 0;
let gen2LiveDestroyed = false;

/** Effective visibility after read-side `compactedGen` filtering (models `isCompactedRevision`). */
const isKeyLive = () => keyGen > compactedGen;
const isMarkLive = () => markGen > compactedGen;
const isPathLive = () => pathState !== 'none' && pathState !== 'cleared' && pathGen > compactedGen;

/** Add gen 1 when free. */
export const addGen1 = () => {
  if (!gen1Added && pendingKind === 'none' && !isKeyLive() && !isMarkLive() && !isPathLive()) {
    gen1Added = true;
    pendingKind = 'add';
    pendingGen = 1;
    pendingId = 1;
  }
};

/** Drop gen 1 once it finished. */
export const dropGen1 = () => {
  if (
    gen1Added &&
    !gen1Dropped &&
    pendingKind === 'none' &&
    !isMarkLive() &&
    pathGen === 1 &&
    pathState === 'done'
  ) {
    gen1Dropped = true;
    pendingKind = 'drop';
    pendingGen = 1;
    pendingId = 2;
  }
};

/** Drop the statically declared path once. */
export const dropDeclared = () => {
  if (!declaredDropped && pendingKind === 'none') {
    declaredDropped = true;
    pendingKind = 'dropDeclared';
    pendingGen = 1;
    pendingId = 5;
  }
};

/** Compact gen 1 once dropped and leftovers drained. */
export const compactGen1 = () => {
  if (
    gen1Dropped &&
    compactedGen === 0 &&
    pendingKind === 'none' &&
    leftoverGen === 0 &&
    markGen === 1
  ) {
    pendingKind = 'compact';
    pendingGen = 1;
    pendingId = 3;
  }
};

/** Reuse the same ID and key in gen 2 after gen 1 has been compacted (even if a stale gen-1 record was resurrected!). */
export const addGen2 = () => {
  if (
    compactedGen === 1 &&
    !gen2Added &&
    pendingKind === 'none' &&
    !isKeyLive() &&
    !isMarkLive() &&
    !isPathLive()
  ) {
    gen2Added = true;
    pendingKind = 'add';
    pendingGen = 2;
    pendingId = 4;
  }
};

/**
 * A later compaction sweep runs AFTER gen 2 is added while a stalled gen-1 `drop` worker
 * may have resurrected `markGen = 1`: must delete only the stray tombstone and NEVER destroy
 * gen 2's live `pathGen = 2`!
 */
export const compactAfterGen2 = () => {
  if (gen2Added && !postGen2Compacted && pendingKind === 'none' && markGen === 1) {
    postGen2Compacted = true;
    pendingKind = 'compactStray';
    pendingGen = 1;
    pendingId = 6;
  }
};

/** Worker p1 picks up the current pending op. */
export const p1Finds = () => {
  if (p1Pc === 'idle' && pendingKind !== 'none') {
    p1Kind = pendingKind;
    p1Gen = pendingGen;
    p1Id = pendingId;
    p1Pc = 'checked';
  }
};

/** Non-atomic `isPending` check before write on swap-only storage (may succeed, then stall!). */
export const p1ChecksPending = () => {
  if (p1Pc !== 'checked') {
    return;
  }
  p1Pc = p1Id === pendingId ? 'first' : 'commit';
};

/** Worker p1 executes step 1 (on swap-only storage, may run AFTER `pendingId` moved on!). */
export const p1First = () => {
  if (p1Pc !== 'first') {
    return;
  }
  if (p1Kind === 'add') {
    // `make()` writes if key is empty/cleared OR holds a stale compacted record (`pathGen <= compactedGen`).
    if (pathState === 'none' || pathState === 'cleared' || pathGen <= compactedGen) {
      pathGen = p1Gen;
      pathState = 'pending';
    }
  } else if (p1Kind === 'drop') {
    if (markGen === 0 || markGen <= compactedGen) {
      markGen = p1Gen;
    }
  } else if (p1Kind === 'dropDeclared') {
    declaredMark = true;
  } else if (p1Kind === 'compact') {
    // Conditional delete guarded by `pendingId` + exact `prev` (deletes cleared marks AND
    // any stale swap-only resurrected `PathRecord` from `p1Gen`).
    if (
      p1Id === pendingId &&
      (pathState === 'cleared' || pathState === 'pending') &&
      pathGen === p1Gen
    ) {
      pathGen = 0;
      pathState = 'none';
    }
  }
  // `compactStray` (stray tombstone `markGen <= compactedGen` when gen 2 is live) intentionally skips gen-2 sub-keys.
  p1Pc = 'second';
};

/** Worker p1 executes step 2. */
export const p1Second = () => {
  if (p1Pc !== 'second') {
    return;
  }
  if (p1Kind === 'add') {
    if (keyGen === 0 || keyGen <= compactedGen) {
      keyGen = p1Gen;
    }
  } else if (p1Kind === 'drop') {
    // Nonce-checked `clearPaths`: only clears if `pathGen === p1Gen`.
    if (pathGen === p1Gen && pathState !== 'none') {
      pathState = 'cleared';
    }
  } else if (p1Kind === 'compact' && p1Id === pendingId) {
    // Deletes dynamic gen-1 marks only; NEVER touches `declaredMark`.
    if (markGen === p1Gen) {
      markGen = 0;
    }
    if (keyGen === p1Gen) {
      keyGen = 0;
    }
  } else if (p1Kind === 'compactStray' && p1Id === pendingId) {
    if (markGen === p1Gen) {
      markGen = 0;
    }
  }
  p1Pc = 'commit';
};

/** Worker p1 commits its op via CAS on `GraphRecord`. */
export const p1Commit = () => {
  if (p1Pc !== 'commit') {
    return;
  }
  if (pendingId === p1Id && pendingKind === p1Kind) {
    if (p1Kind === 'drop') {
      leftoverGen = p1Gen;
    } else if (p1Kind === 'compact') {
      compactedGen = p1Gen;
    }
    pendingKind = 'none';
    pendingGen = 0;
    pendingId = 0;
    p1Pc = 'idle';
  } else {
    p1Pc = 'stray';
  }
};

/** Worker p1 cleans up strays after losing CAS (never deletes `declaredMark`). */
export const p1RemoveStrays = () => {
  if (p1Pc !== 'stray') {
    return;
  }
  if (p1Kind === 'add' && (compactedGen >= p1Gen || markGen === p1Gen)) {
    if (pathGen === p1Gen && pathState !== 'none') {
      pathState = 'cleared';
    }
    if (compactedGen >= p1Gen && keyGen === p1Gen) {
      keyGen = 0;
    }
  }
  if (p1Kind === 'drop' && compactedGen >= p1Gen && markGen === p1Gen) {
    markGen = 0;
  }
  // `dropDeclared` strays NEVER delete `declaredMark`!
  p1Pc = 'idle';
};

/** Worker p2 mirrors p1. */
export const p2Finds = () => {
  if (p2Pc === 'idle' && pendingKind !== 'none') {
    p2Kind = pendingKind;
    p2Gen = pendingGen;
    p2Id = pendingId;
    p2Pc = 'checked';
  }
};

export const p2ChecksPending = () => {
  if (p2Pc !== 'checked') {
    return;
  }
  p2Pc = p2Id === pendingId ? 'first' : 'commit';
};

export const p2First = () => {
  if (p2Pc !== 'first') {
    return;
  }
  if (p2Kind === 'add') {
    if (pathState === 'none' || pathState === 'cleared' || pathGen <= compactedGen) {
      pathGen = p2Gen;
      pathState = 'pending';
    }
  } else if (p2Kind === 'drop') {
    if (markGen === 0 || markGen <= compactedGen) {
      markGen = p2Gen;
    }
  } else if (p2Kind === 'dropDeclared') {
    declaredMark = true;
  } else if (p2Kind === 'compact') {
    if (
      p2Id === pendingId &&
      (pathState === 'cleared' || pathState === 'pending') &&
      pathGen === p2Gen
    ) {
      pathGen = 0;
      pathState = 'none';
    }
  }
  // `compactStray` intentionally skips gen-2 sub-keys.
  p2Pc = 'second';
};

export const p2Second = () => {
  if (p2Pc !== 'second') {
    return;
  }
  if (p2Kind === 'add') {
    if (keyGen === 0 || keyGen <= compactedGen) {
      keyGen = p2Gen;
    }
  } else if (p2Kind === 'drop') {
    if (pathGen === p2Gen && pathState !== 'none') {
      pathState = 'cleared';
    }
  } else if (p2Kind === 'compact' && p2Id === pendingId) {
    if (markGen === p2Gen) {
      markGen = 0;
    }
    if (keyGen === p2Gen) {
      keyGen = 0;
    }
  } else if (p2Kind === 'compactStray' && p2Id === pendingId) {
    if (markGen === p2Gen) {
      markGen = 0;
    }
  }
  p2Pc = 'commit';
};

export const p2Commit = () => {
  if (p2Pc !== 'commit') {
    return;
  }
  if (pendingId === p2Id && pendingKind === p2Kind) {
    if (p2Kind === 'drop') {
      leftoverGen = p2Gen;
    } else if (p2Kind === 'compact') {
      compactedGen = p2Gen;
    }
    pendingKind = 'none';
    pendingGen = 0;
    pendingId = 0;
    p2Pc = 'idle';
  } else {
    p2Pc = 'stray';
  }
};

export const p2RemoveStrays = () => {
  if (p2Pc !== 'stray') {
    return;
  }
  if (p2Kind === 'add' && (compactedGen >= p2Gen || markGen === p2Gen)) {
    if (pathGen === p2Gen && pathState !== 'none') {
      pathState = 'cleared';
    }
    if (compactedGen >= p2Gen && keyGen === p2Gen) {
      keyGen = 0;
    }
  }
  if (p2Kind === 'drop' && compactedGen >= p2Gen && markGen === p2Gen) {
    markGen = 0;
  }
  p2Pc = 'idle';
};

/** Runner picks up leftovers and acknowledges them (may still hold stale `runnerLeftoverGen`!). */
export const runnerDrainsLeftovers = () => {
  if (leftoverGen !== 0) {
    runnerLeftoverGen = leftoverGen;
    leftoverGen = 0;
  }
};

/** Stale or current runner calls nonce-checked `clearPaths` on its captured leftover. */
export const runnerClearsLeftover = () => {
  if (runnerLeftoverGen !== 0) {
    if (pathGen === runnerLeftoverGen && pathState !== 'none') {
      pathState = 'cleared';
    }
    runnerLeftoverGen = 0;
  }
};

/**
 * The turn's runner adopts and executes whichever live, uncompacted pending path exists.
 * `OpenGraph.openPaths` and `takeChanges` always run `graphs.open()`/`graphs.current()`
 * (which carries out `pending.compact`) before adopting paths, so `pendingKind !== 'compact'`.
 */
export const runnerRuns = () => {
  if (
    pendingKind !== 'compact' &&
    pathState === 'pending' &&
    pathGen > compactedGen &&
    markGen !== pathGen
  ) {
    if (pathGen === 1) {
      pathState = 'done';
      gen1Runs = gen1Runs === 0 ? 1 : 2;
    } else if (pathGen === 2) {
      pathState = 'done';
      gen2Runs = gen2Runs === 0 ? 1 : 2;
    }
  }
  if (gen2Added && pendingKind === 'none' && pathGen === 2 && pathState === 'cleared') {
    gen2LiveDestroyed = true;
  }
};

/** Neither generation ever executes more than once, even under swap-only worker stalls. */
export const invRunsOncePerGen = () => gen1Runs < 2 && gen2Runs < 2;

/** Neither a stale drop nor stale leftover cleanup ever destroys gen 2's live path. */
export const invGen2NeverDestroyed = () => !gen2LiveDestroyed;

/** Once the declared path's drop committed, its tombstone is NEVER deleted by compaction or strays. */
export const invDeclaredTombstoneKept = () =>
  !declaredDropped || pendingKind === 'dropDeclared' || declaredMark;

/** Once compacted and quiescent, gen 1 never blocks reuse or leaves live gen-1 records. */
export const invNoBlockingGen1AfterCompact = () =>
  p1Pc !== 'idle' ||
  p2Pc !== 'idle' ||
  pendingKind !== 'none' ||
  compactedGen < 1 ||
  ((!isKeyLive() || keyGen === 2) &&
    (!isMarkLive() || markGen === 2) &&
    (!isPathLive() || pathGen === 2));
