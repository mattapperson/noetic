/** Waits for a cassette harness's work to settle when it closes (spec 39). */

import { heldCallsOf } from '../runtime/held-calls';
import type { CassetteManager } from './deps/runtime';
import { ANY_CASSETTE_SESSION, cassetteBlockedByOf } from './deps/runtime';
import type { Session } from './session';

//#region Types

/** A root `run()` whose `finally` has not run yet. */
export interface PendingRoot {
  threadId: string;
  /** It runs inside a tool of another turn, which owns what it records. */
  nested: boolean;
}

export interface CassetteCloseHost {
  harness: Parameters<typeof heldCallsOf>[0];
  manager: CassetteManager;
  /** Whether a root `run()` writes to its thread's stream. */
  interactive: boolean;
  sessions: ReadonlyMap<string, Session>;
  /** Each pending root, under the promise that resolves once it is done. */
  pendingRoots: ReadonlyMap<Promise<void>, PendingRoot>;
}

/** The work in flight when a pass begins, abandoned threads left out. */
interface Survey {
  roots: Array<
    [
      done: Promise<void>,
      root: PendingRoot,
    ]
  >;
  turns: Array<
    [
      threadId: string,
      session: Session,
    ]
  >;
  /** Every thread with a root or a turn in `roots` and `turns`. */
  busy: ReadonlySet<string>;
  /** Threads waiting on a person's decision. */
  held: ReadonlySet<string>;
}

//#endregion

//#region Wait graph

/**
 * Compute every thread currently blocked on a person-waiting hold: threads
 * directly suspended inside `waitOnHeldCalls` plus their transitive closure
 * over `cassetteBlockedByOf(harness)`. `waitForIdle()` (`ANY_CASSETTE_SESSION`)
 * matches only when a blocked thread has a non-idle session, never when only
 * a root `run()` is held.
 */
function blockedThreads({ harness, sessions }: CassetteCloseHost): Set<string> {
  const blocked = new Set(heldCallsOf(harness).activeWaiterThreads());
  if (blocked.size === 0) {
    return blocked;
  }
  const graph = cassetteBlockedByOf(harness);
  const hasBlockedSession = (): boolean => {
    for (const tid of blocked) {
      const s = sessions.get(tid);
      if (s && !s.runner.isIdle()) {
        return true;
      }
    }
    return false;
  };
  let changed = true;
  while (changed) {
    changed = false;
    const blockedSession = hasBlockedSession();
    for (const [waiterThread, targets] of graph) {
      if (blocked.has(waiterThread)) {
        continue;
      }
      for (const target of targets.keys()) {
        if (target === ANY_CASSETTE_SESSION ? blockedSession : blocked.has(target)) {
          blocked.add(waiterThread);
          changed = true;
          break;
        }
      }
    }
  }
  return blocked;
}

/**
 * Threads whose stream a ring of waits hangs on: some thread is parked
 * reading the stream while the stream's own thread waits, directly or through
 * other threads, on that reader. The shortest ring is a root reading its own
 * thread's stream. No thread in a ring can move, so only ending the stream
 * breaks it.
 *
 * A thread that waits on a ring from outside it is left alone: it wakes once
 * the ring breaks, and may still write.
 *
 * The waits are kept per thread, so a thread at work while one of its reads
 * is parked in a ring cannot be told from one that is all in the ring.
 */
function ringReadThreads(
  { harness, sessions }: CassetteCloseHost,
  { busy, held }: Survey,
): Set<string> {
  const graph = cassetteBlockedByOf(harness);
  const inPlay = (threadId: string): boolean => busy.has(threadId) && !held.has(threadId);
  const turnThreads = (): string[] =>
    [
      ...sessions,
    ]
      .filter(([, session]) => !session.runner.isIdle())
      .map(([threadId]) => threadId);
  const waitsOn = (threadId: string): string[] =>
    [
      ...(graph.get(threadId)?.keys() ?? []),
    ]
      .flatMap((target) => (target === ANY_CASSETTE_SESSION ? turnThreads() : target))
      .filter(inPlay);
  const reaches = (from: string, to: string): boolean => {
    const seen = new Set([
      from,
    ]);
    const left = [
      from,
    ];
    for (let at = left.pop(); at !== undefined; at = left.pop()) {
      if (at === to) {
        return true;
      }
      for (const next of waitsOn(at)) {
        if (!seen.has(next)) {
          seen.add(next);
          left.push(next);
        }
      }
    }
    return false;
  };
  const read = new Set<string>();
  for (const [reader, targets] of graph) {
    if (!inPlay(reader)) {
      continue;
    }
    for (const [target, waits] of targets) {
      if (target === ANY_CASSETTE_SESSION || waits.reads === 0 || !inPlay(target)) {
        continue;
      }
      if (reaches(target, reader)) {
        read.add(target);
      }
    }
  }
  return read;
}

//#endregion

//#region Close passes

function surveyWork(host: CassetteCloseHost, abandoned: ReadonlySet<string>): Survey {
  const roots = [
    ...host.pendingRoots,
  ].filter(([, { threadId }]) => !abandoned.has(threadId));
  const turns = [
    ...host.sessions,
  ].filter(([threadId, session]) => !abandoned.has(threadId) && !session.runner.isIdle());
  return {
    roots,
    turns,
    busy: new Set([
      ...roots.map(([, { threadId }]) => threadId),
      ...turns.map(([threadId]) => threadId),
    ]),
    held: blockedThreads(host),
  };
}

/** End the stream of every thread nothing can still write to, and of every ring of waits. */
function endUnwrittenStreams(
  host: CassetteCloseHost,
  survey: Survey,
  abandoned: ReadonlySet<string>,
): void {
  const rootThreads = new Set(survey.roots.map(([, { threadId }]) => threadId));
  const ringRead = ringReadThreads(host, survey);
  for (const [threadId, session] of host.sessions) {
    // A held thread's stream stays open: ending it would wake a reader
    // that is abandoned with it.
    if (survey.held.has(threadId) || abandoned.has(threadId)) {
      continue;
    }
    const writing = !session.runner.isIdle() || (host.interactive && rootThreads.has(threadId));
    if (!writing || ringRead.has(threadId)) {
      session.runner.broadcaster.complete();
    }
  }
}

/** Give up on the busy threads that wait on a hold. Returns whether there were any. */
function abandonHeldThreads(
  { manager }: CassetteCloseHost,
  { roots, turns, busy, held }: Survey,
  abandoned: Set<string>,
): boolean {
  const owners = new Set([
    ...roots.filter(([, { nested }]) => !nested).map(([, { threadId }]) => threadId),
    ...turns.map(([threadId]) => threadId),
  ]);
  const stuck = [
    ...busy,
  ].filter((threadId) => held.has(threadId));
  for (const threadId of stuck) {
    if (owners.has(threadId)) {
      manager.closeTurn(threadId, 'held');
    }
    abandoned.add(threadId);
  }
  return stuck.length > 0;
}

//#endregion

//#region Public API

/**
 * Wait until every in-flight cassette root `run()` and session turn settles.
 *
 * Each pass ends the stream of every thread nothing can still write to, so a
 * reader of it finishes and commits: a thread with no turn in flight and, on
 * an interactive harness, no root `run()` (only there does a root write to
 * its thread's stream), or one a ring of waits hangs on. It then abandons
 * the threads waiting, directly or through other threads, on a hold; their
 * streams stay open. Unrelated turns finish and commit.
 */
export async function drainCassetteForClose(host: CassetteCloseHost): Promise<void> {
  const releases = [
    ...host.sessions.values(),
  ].map((session) => session.runner.enterShortfallWait());
  const abandoned = new Set<string>();
  try {
    for (;;) {
      // Listen before reading the wait graph, so a wait added later wakes this pass.
      const waiterWait = heldCallsOf(host.harness).whenWaiterAdded();
      try {
        const survey = surveyWork(host, abandoned);
        endUnwrittenStreams(host, survey, abandoned);
        if (survey.busy.size === 0) {
          return;
        }
        if (abandonHeldThreads(host, survey, abandoned)) {
          continue;
        }
        await Promise.race([
          ...survey.roots.map(([done]) => done),
          ...survey.turns.map(([, session]) => session.runner.whenIdle()),
          waiterWait.promise,
        ]);
      } finally {
        waiterWait.cancel();
      }
    }
  } finally {
    for (const release of releases) {
      release();
    }
  }
}

//#endregion
