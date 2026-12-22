/**
 * Which paths of an `inParallel` an earlier run had started. A run that resumes gives those
 * their places before any other: completed paths replay at once, so paths they had not yet
 * made ready could otherwise get ahead of one that was waiting, and take its place.
 */

import type { Context } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import type { ContextImpl } from '../runtime/context-impl';
import { isBeneath } from '../runtime/durable/parking';
import { heldCallsOf, heldScopeOf } from '../runtime/held-calls';
import type { PathRun } from './parallel-run';
import { underLease } from './parallel-run';
import { pendingPlaces } from './path-renewal';
import type { PathSchedule } from './path-schedule';

/** The places at which `child`'s execution left something pending, or holds a call. */
async function openPlaces(child: ContextImpl): Promise<string[]> {
  const held = await heldCallsOf(child.harness).list(heldScopeOf(frameworkCast<Context>(child)));
  return [
    ...(await pendingPlaces(child)),
    ...held.map(({ callId }) => callId),
  ];
}

/** The indices of the paths that recorded, left pending or hold something. */
export async function startedPaths<TContext, I, O>(
  run: PathRun<TContext, I, O>,
  dependsOn: PathSchedule<unknown>['dependsOn'],
): Promise<number[]> {
  const { childContexts, concurrency } = run;
  const [first] = childContexts;
  const ledger = first?.ledger;
  // Without dependencies paths start as declared, on a resume too; and with a place for every
  // path, none is ever in another's way.
  if (!dependsOn || !ledger?.mayHavePending || concurrency >= childContexts.length) {
    return [];
  }
  const places = await underLease(run, () => openPlaces(first)).catch((error: unknown) => {
    if (ledger.isLeased) {
      throw error;
    }
    // Nothing would run the turn again, and all that is lost is which path goes first.
    return [];
  });
  return childContexts.flatMap((child, index) => {
    const path = child.currentPath();
    return ledger.hasBegun(path) || places.some((place) => isBeneath(place, path))
      ? [
          index,
        ]
      : [];
  });
}
