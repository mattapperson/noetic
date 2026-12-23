/**
 * Harness state that core modules share but that must never be reachable from
 * the harness object itself: anything holding `ctx.harness` (a tool, a step, a
 * context layer) could otherwise cast its way to the connection registry and
 * drive a connection around the gates. The store is keyed by harness and is
 * not exported from any package entry point.
 */

import { frameworkCast, realHarnessOf, registerHarnessFacade } from '@noetic-tools/types';

//#region Types

/** The internal slots a harness fills when it is constructed. */
export interface HarnessInternalSlots {
  /** The connection registry steps and tools resolve connections through (spec 35). */
  connectionRegistry: unknown;
  /** The verifier `step.verify` uses (spec 37). */
  verifier: unknown;
  /** Runs an extraction under the harness’s provider and replay policy. */
  extract: unknown;
  /** Set when `close()` starts to take connections away: one lost from here on was lost to it. */
  closing: true;
  /** Whether the planner may offer extraction on this turn. */
  planExtract: unknown;
  /** The harness's `environment.secrets` resolver (spec 35 § Secrets). */
  secrets: unknown;
  /** The reporter that tells the plans context layers keep (spec 08 § Tool calls, plans and agent settings). */
  layerPlans: unknown;
  initLayerNamespace: unknown;
  disposeNamespaces: unknown;
  recallCacheFor: unknown;
  /** Says why an open graph could not be added to where it is about to run. */
  openGraphProblem: unknown;
}

type HarnessInternalKey = keyof HarnessInternalSlots;

//#endregion

//#region Store

const INTERNALS = new WeakMap<object, Partial<HarnessInternalSlots>>();

//#endregion

//#region Public API

export { realHarnessOf, registerHarnessFacade };

/** Records internal slots of a harness, merged over any it already has. */
export function setHarnessInternals(harness: object, slots: Partial<HarnessInternalSlots>): void {
  const real = realHarnessOf(harness);
  INTERNALS.set(real, {
    ...INTERNALS.get(real),
    ...slots,
  });
}

/**
 * Reads one internal slot of a harness, typed by the caller (the slot's owner
 * sits in a higher layer than this module, so the type is supplied, not imported).
 */
export function harnessInternal<T>(harness: unknown, key: HarnessInternalKey): T | undefined {
  if (typeof harness !== 'object' || harness === null) {
    return undefined;
  }
  const real = realHarnessOf(harness);
  const value = INTERNALS.get(real)?.[key];
  if (value === undefined) {
    return undefined;
  }
  return frameworkCast<T>(value);
}

/** Whether `harness.close()` has begun to take connections and agents away. */
export function isHarnessClosing(harness: unknown): boolean {
  return harnessInternal<true>(harness, 'closing') === true;
}

//#endregion
