/**
 * Steps that run in a named context (`step.context`): what they start from, what a failed
 * one undoes, and the check that this process may still write to it.
 */

import type { StorageAdapter } from '@noetic-tools/types';
import { frameworkCast, NoeticErrorImpl } from '@noetic-tools/types';
import type { ContextImpl } from '../runtime/context-impl';
import {
  loadAcceptedNamespace,
  rewindNamespaceState,
  snapshotNamespace,
} from '../runtime/durable/namespace-checkpoints';
import { markAppliedSteers } from '../runtime/steer-inbox';
import { harnessInternal } from '../util/harness-internals';
import { parseRecordedItems } from './recorded-items';

/** @throws `cancelled` when `ctx` is a named context whose run was aborted. */
export function assertNamedRunning(ctx: ContextImpl | null): void {
  if (ctx?.contextNamespace !== undefined && ctx.aborted) {
    throw new NoeticErrorImpl({
      kind: 'cancelled',
      reason: ctx.abortReason ?? 'context aborted',
    });
  }
}

/** Retention and durable:false can leave the step without a fenced receipt. */
export async function verifyUnrecordedWriter(ctx: ContextImpl): Promise<void> {
  assertNamedRunning(ctx);
  const ledger = ctx.ledger;
  if (ledger?.writerTerm === undefined) {
    return;
  }
  const { storage } = frameworkCast<{
    storage?: StorageAdapter;
  }>(ctx.harness.config);
  const guard = ctx.writerGuard();
  if (!guard.check(await storage?.get(guard.key))) {
    await ledger.verifyHeld();
    throw new NoeticErrorImpl({
      kind: 'cancelled',
      reason: 'named writer cancelled',
    });
  }
}

/** Notes where a named context stands before an attempt. Returns what takes it back there. */
export async function markNamedAttempt(ctx: ContextImpl): Promise<() => Promise<void>> {
  const state = await snapshotNamespace(ctx);
  const items = ctx.markNamedItems();
  const requeueSteers = markAppliedSteers(ctx);
  return async () => {
    items();
    requeueSteers();
    await rewindNamespaceState(ctx, state);
  };
}

/** Prepares a named context for a step. Returns what undoes the step, should it fail. */
export async function stageNamedStep(
  lane: ContextImpl | null,
): Promise<(() => Promise<void>) | undefined> {
  if (lane?.contextNamespace === undefined) {
    return undefined;
  }
  primeNamedHistory(lane);
  await loadAcceptedNamespace(lane);
  await harnessInternal<(ctx: ContextImpl) => Promise<void>>(
    lane.harness,
    'initLayerNamespace',
  )?.(lane);
  assertNamedRunning(lane);
  const state = await snapshotNamespace(lane);
  lane.stageNamedItems();
  return () => {
    lane.closeNamedItems();
    return rewindNamespaceState(lane, state);
  };
}

/** Restores the items the ledger holds for the named contexts beneath `ctx`. */
export function primeNamedHistory(ctx: ContextImpl): void {
  const owner = ctx.namespacePath();
  for (const [, entry] of ctx.ledger?.acceptedHistory() ?? []) {
    if (entry.namespaceState?.owner !== owner || !entry.itemNamespaces) {
      continue;
    }
    const items = parseRecordedItems(ctx, entry.items ?? []);
    if (!items) {
      continue;
    }
    for (const [i, item] of items.entries()) {
      const named = entry.itemNamespaces[i];
      if (named) {
        ctx.putNamedHistory(named, item, true);
      }
    }
  }
}
