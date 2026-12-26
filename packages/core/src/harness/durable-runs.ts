/** What a root run keeps in storage: its starting snapshot, its ledger, and where the next run starts (spec 23). */

import type { Context, StorageAdapter } from '@noetic-tools/types';
import { NoeticErrorImpl } from '@noetic-tools/types';
import { forgetSent } from '../runtime/held-calls';
import { clearPendingEntries } from './deps/interpreter';
import { ContextImpl, captureCheckpoint } from './deps/runtime';

//#region Types

export interface DurableRunsHost {
  readonly harness: Parameters<typeof captureCheckpoint>[0] &
    Parameters<typeof forgetSent>[0] & {
      readonly config: {
        readonly storage?: StorageAdapter;
      };
    };
  /** Whether `execute()` turns run under a lease. */
  leasesTurns(): boolean;
}

//#endregion

//#region Public API

export class DurableRuns {
  readonly #host: DurableRunsHost;
  /** Checkpoint capture in flight per execution id — see `save`. */
  private readonly pending = new Map<string, Promise<boolean>>();

  constructor(host: DurableRunsHost) {
    this.#host = host;
  }

  /**
   * Capture `ctx` behind any capture still in flight for the same execution, and
   * resolve true when this one landed. Every step in the tree checkpoints its root,
   * and concurrent paths would otherwise race their writes: on a networked adapter an
   * older snapshot could land last and win.
   */
  save(ctx: Context): Promise<boolean> {
    const prior = this.pending.get(ctx.id);
    const next = (prior ?? Promise.resolve(true)).then(() => {
      // A harness that was replaced must not overwrite the new holder's snapshot.
      if (ctx instanceof ContextImpl && ctx.ledger?.isHeld === false) {
        return false;
      }
      return captureCheckpoint(this.#host.harness, ctx);
    });
    this.pending.set(ctx.id, next);
    void next.finally(() => {
      if (this.pending.get(ctx.id) === next) {
        this.pending.delete(ctx.id);
      }
    });
    return next;
  }

  /**
   * Save the baseline before a leased turn can reach a provider. A turn with
   * no baseline and no completed ledger entry could otherwise restore as a
   * fresh execution and lose its pending intents.
   *
   * An unfinished run starts again from storage, including its ledger.
   */
  async begin(ctx: Context, storedTurn?: boolean): Promise<void> {
    if (!this.#host.harness.checkpointStore || !(ctx instanceof ContextImpl)) {
      return;
    }
    if (ctx.hasUnfinishedRun()) {
      await this.rebuildFromStorage(ctx);
    }
    ctx.beginRun();
    const saved = this.save(ctx);
    if (storedTurn && this.#host.leasesTurns() && !(await saved)) {
      await ctx.ledger?.verifyHeld();
      throw new NoeticErrorImpl({
        kind: 'ledger_write_failed',
        executionId: ctx.id,
        path: 'snapshot',
        cause: new Error('The turn baseline could not be saved.'),
      });
    }
  }

  /**
   * A finished run is the next run's starting point: persist the live log and counts,
   * then drop the run's positional ledger entries, which no later resume can reach.
   * They are kept when the snapshot failed to land, since that snapshot still points
   * at this run's start. A failed run skips this entirely — it is what a resume repeats.
   */
  async end(ctx: Context): Promise<void> {
    const { checkpointStore, config } = this.#host.harness;
    if (!checkpointStore || !(ctx instanceof ContextImpl)) {
      return;
    }
    ctx.endRun();
    // What an earlier release sent was part of this run or of one before it.
    ctx.keysByPlace = true;
    if (await this.save(ctx)) {
      await ctx.ledger?.dropPaths();
      await forgetSent(this.#host.harness, ctx);
    }
    if (config.storage) {
      await clearPendingEntries(config.storage, ctx.id);
    }
  }

  /**
   * Stand `ctx` at its stored baseline and give it the stored ledger. Without a
   * snapshot (its save failed), the baseline the context fixed in memory when the run
   * began is the best record left.
   */
  private async rebuildFromStorage(ctx: ContextImpl): Promise<void> {
    const { harness } = this.#host;
    await this.pending.get(ctx.id);
    const snapshot = await harness.checkpointStore?.load(ctx.id).catch(() => null);
    ctx.savedChildNamespaces = snapshot?.childNamespaces;
    ctx.allowItemTypes(snapshot?.customItemTypes ?? []);
    const itemSchemas = ctx.itemSchemas ?? harness.itemSchemas;
    ctx.rebase(
      snapshot
        ? {
            items: itemSchemas.parseMany(snapshot.itemLog.items),
            occurrences: snapshot.occurrences,
            responseItems: snapshot.responseItems && itemSchemas.parseMany(snapshot.responseItems),
            namespaceItems: Object.fromEntries(
              Object.entries(snapshot.namespaceItems ?? {}).map(([name, items]) => [
                name,
                itemSchemas.parseMany(items),
              ]),
            ),
          }
        : ctx.runBaseline(),
    );
    const recovered = await harness.stepLedgerStore?.load(ctx.id);
    if (recovered) {
      ctx.ledger?.adopt(recovered);
    }
  }
}

//#endregion
