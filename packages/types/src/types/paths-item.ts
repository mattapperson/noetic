/** A change to the paths of an open graph, as `AgentHarness.execute()` takes it. */

import type { WorkflowNode } from '../schemas/workflow';

/** @public The `type` of a {@link PathsItem}. */
export const PATHS_ITEM_TYPE = 'noetic:paths';

/**
 * @public
 * A change to the paths of an open graph that takes additions: a JSON `inParallel` node
 * with `open: true`, named by its id as `parallel`. It is passed to
 * `AgentHarness.execute()` on the graph's thread and never written to the conversation.
 *
 * - `add` gives the graph more paths: JSON workflow nodes, each with an unused id and
 *   `dependsOn` naming paths of the graph or of the same item. All are added or none.
 *   `key` names the addition: the same key and nodes deduplicate in the same graph
 *   execution while its addition receipt is retained. Compaction can retire that receipt
 *   and free dropped ids while the graph is still open, so an uncertain addition is not
 *   safe to resend if the receipt may have been pruned or the graph execution changed.
 *   Reconcile side-effecting work against independent durable effect records before retrying.
 * - `close` ends it: no more paths are added, and the graph is over once every path is.
 * - `drop` forgets paths that have ended and that no remaining path depends on. Their ids
 *   stay taken until compacted.
 * - `compact` prunes historical addition receipts, drop tombstones, and cleared marks up
 *   to the given revision and/or age watermark so long-lived open graphs stay bounded.
 *
 * Passed on its own, `execute()` resolves a {@link PathsReceipt} as soon as the change is
 * stored. A change that cannot be made fails with `paths_refused` and changes nothing.
 */
export type PathsItem =
  | {
      readonly type: typeof PATHS_ITEM_TYPE;
      readonly parallel: string;
      readonly key: string;
      readonly add: ReadonlyArray<WorkflowNode>;
    }
  | {
      readonly type: typeof PATHS_ITEM_TYPE;
      readonly parallel: string;
      readonly close: true;
    }
  | {
      readonly type: typeof PATHS_ITEM_TYPE;
      readonly parallel: string;
      readonly drop: ReadonlyArray<string>;
    }
  | {
      readonly type: typeof PATHS_ITEM_TYPE;
      readonly parallel: string;
      readonly compact: {
        /** Prune tombstones and addition receipts from revisions <= this value. Defaults to current `heard` revision. */
        readonly beforeRevision?: number;
        /** Prune tombstones and addition receipts older than this epoch ms. */
        readonly beforeMs?: number;
      };
    };

/** @public What `execute()` answers a {@link PathsItem} with. */
export interface PathsReceipt {
  /** `duplicate`: the same change was made before, and nothing changed now. */
  readonly status: 'applied' | 'duplicate';
  /** Compaction summary when the item was a `compact` operation. */
  readonly compacted?: {
    readonly additions: number;
    readonly tombstones: number;
    readonly clearedMarks: number;
    readonly throughRevision: number;
  };
}

/** @public True for a {@link PathsItem}. */
export function isPathsItem(value: unknown): value is PathsItem {
  return (
    typeof value === 'object' && value !== null && 'type' in value && value.type === PATHS_ITEM_TYPE
  );
}
