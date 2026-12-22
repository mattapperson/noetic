/** The context layers of named contexts: their state is loaded once per name in an execution, and disposed with it. */

import type {
  Context,
  ContextLayer,
  ExecutionContext,
  Step,
  StorageAdapter,
} from '@noetic-tools/types';
import { NoeticConfigError, NoeticErrorImpl } from '@noetic-tools/types';
import type { LayerStateStore } from './deps/context';
import {
  completeLayers,
  disposeLayers,
  initLayers,
  layerStateId,
  lineageKey,
} from './deps/context';
import type { CheckpointStore } from './deps/runtime';
import {
  ContextImpl,
  clearNamedRecall,
  createInMemoryStorage,
  rewindNamespaceState,
  rootIdOf,
  seedNamespaceBaseline,
  snapshotNamespace,
} from './deps/runtime';
import { hasNamedContext } from './flow-version';

//#region Types

export interface LayerNamespacesHost {
  readonly harness: {
    readonly config: {
      readonly storage?: StorageAdapter;
    };
    readonly checkpointStore?: CheckpointStore;
    readonly layerStateStore: LayerStateStore;
  };
  /** Whether the harness keeps `execute()` threads in storage. */
  keepsSessions(): boolean;
  watchPlans(ctx: Context, layers: ReadonlyArray<ContextLayer>): void;
  toExecCtx(ctx: Context): ExecutionContext;
  storeFor(ctx: Context): LayerStateStore;
  saveCheckpoint(ctx: Context): Promise<boolean>;
}

type NamespaceEntry =
  ContextImpl['layerNamespaces'] extends Map<string, infer Entry> ? Entry : never;

/** One load of a named context's layers. */
interface NamespaceLoad {
  ctx: ContextImpl;
  owner: ContextImpl;
  entry: NamespaceEntry;
  exec: ExecutionContext;
  storage: StorageAdapter;
  /** The turn holds the thread's lease, so its state goes to storage with the turn's own writes. */
  leased: boolean;
}

//#endregion

//#region Helpers

/** Refuse two layers with one id and different definitions in overlapping scopes of a name. */
function checkOverlap(
  owner: ContextImpl,
  contextNamespace: string,
  layers: ReadonlyArray<ContextLayer>,
): void {
  const loadedLayers = owner.layerNamespaces.get(contextNamespace)?.layers;
  const conflict = layers.find((layer) => {
    const loaded = loadedLayers?.get(layer.id);
    return loaded && loaded !== layer && owner.scopedLayerCount(contextNamespace, layer.id) > 1;
  });
  if (!conflict) {
    return;
  }
  throw new NoeticConfigError({
    code: 'WORKFLOW_VALIDATION_FAILED',
    message: `Context '${contextNamespace}' has overlapping scoped layers named '${conflict.id}'.`,
    hint: 'Use distinct layer IDs for different definitions in overlapping withContext scopes.',
  });
}

//#endregion

//#region Public API

export class LayerNamespaces {
  readonly #host: LayerNamespacesHost;

  constructor(host: LayerNamespacesHost) {
    this.#host = host;
  }

  /** Load the active layer set once per namespace in this execution. */
  async init(ctx: ContextImpl): Promise<void> {
    const { contextNamespace, layers } = ctx;
    const owner = ctx.namespaceOwner();
    if (owner.isolateNamespaces) {
      owner.namespaceStorage ??= createInMemoryStorage({
        swap: true,
      });
    }
    const storage = owner.namespaceStorage ?? this.#host.harness.config.storage;
    if (contextNamespace === undefined || !storage) {
      return;
    }
    const leased = ctx.ledger?.writerTerm !== undefined;
    if (leased || (!owner.isolateNamespaces && this.#host.keepsSessions())) {
      this.requireStorage(leased);
    }
    if (!layers?.length) {
      return;
    }
    const active = layers.filter((layer) => this.isActive(ctx, owner, layer));
    if (active.length !== layers.length) {
      ctx.setNamespaceLayers(active);
    }
    checkOverlap(owner, contextNamespace, active);
    const entry: NamespaceEntry = owner.layerNamespaces.get(contextNamespace) ?? {
      layers: new Map<string, ContextLayer>(),
      initialized: false,
    };
    entry.view = ctx;
    const exec = this.#host.toExecCtx(ctx);
    ctx.noteScopedLineage(lineageKey(exec));
    owner.layerNamespaces.set(contextNamespace, entry);
    this.#host.watchPlans(ctx, active);
    const load: NamespaceLoad = {
      ctx,
      owner,
      entry,
      exec,
      storage,
      leased,
    };
    const ready = (entry.ready ?? Promise.resolve()).then(async () => {
      const unseen = entry.initialized
        ? active.filter((layer) => entry.layers.get(layer.id) === undefined)
        : active;
      if (unseen.length > 0) {
        await this.loadLayers(load, unseen);
      }
      if (entry.baselinePending) {
        await this.saveBaseline(ctx);
      }
      entry.baselinePending = false;
      entry.initialized = true;
    });
    entry.ready = ready;
    try {
      await ready;
    } finally {
      if (entry.ready === ready) {
        entry.ready = undefined;
      }
    }
  }

  /** Dispose every named context `ctx` owns. */
  async dispose(ctx: Context, aborted = false): Promise<void> {
    if (!(ctx instanceof ContextImpl)) {
      return;
    }
    const owner = ctx.namespaceOwner();
    if (owner.id !== ctx.id) {
      return;
    }
    for (const [contextNamespace, entry] of owner.layerNamespaces) {
      if (entry.view?.aborted) {
        clearNamedRecall(entry.view);
      }
      const writer =
        !aborted && entry.view?.aborted ? owner.pendingNamespace(contextNamespace) : undefined;
      // Take the entry before awaiting so cancellation and turn cleanup cannot both dispose it.
      owner.layerNamespaces.delete(contextNamespace);
      const dispose = async () => {
        await writer;
        await entry.ready?.catch(() => undefined);
        const view = entry.view;
        if (view) {
          const layers = [
            ...entry.layers.values(),
          ].filter((layer) => layer !== undefined);
          const exec = this.#host.toExecCtx(view);
          if (aborted) {
            await completeLayers({
              layers,
              ctx: exec,
              log: view.itemLog,
              outcome: 'aborted',
              store: this.#host.storeFor(ctx),
            });
          }
          await disposeLayers({
            layers,
            ctx: exec,
            store: this.#host.storeFor(ctx),
          });
        } else {
          this.#host.harness.layerStateStore.cleanup(
            layerStateId({
              id: ctx.id,
              contextNamespace,
              namespaceBoundaryId: ctx.namespaceBoundaryId,
            }),
          );
        }
      };
      if (writer) {
        // A losing branch can finish its hook after the winner releases the turn lease.
        void dispose().catch((error: unknown) => {
          console.warn(`[noetic] context '${contextNamespace}' cleanup failed:`, error);
        });
      } else {
        await dispose();
      }
    }
  }

  /**
   * Check that storage can keep named contexts durably, for a turn that needs it to.
   *
   * @throws NoeticConfigError `WORKFLOW_VALIDATION_FAILED` when it cannot. A `graph`
   *   that names no context is let through.
   */
  requireStorage(leased: boolean, graph?: Step): void {
    const { config, checkpointStore } = this.#host.harness;
    if (
      (leased && config.storage?.swapGuarded && checkpointStore?.saveGuarded) ||
      (graph && !hasNamedContext(graph))
    ) {
      return;
    }
    throw new NoeticConfigError({
      code: 'WORKFLOW_VALIDATION_FAILED',
      message:
        'Durable named contexts require a turn lease, guarded storage and guarded checkpoints.',
      hint: 'Run the workflow with harness.execute() using a storage adapter with swapGuarded and its default checkpoint store.',
    });
  }

  /** Whether no context from `ctx` up to the namespace's owner has disabled `layer`. */
  private isActive(ctx: ContextImpl, owner: ContextImpl, layer: ContextLayer): boolean {
    for (let view: Context | null = ctx; view; view = view.parent) {
      if (view.id === owner.id && !owner.isolateNamespaces) {
        break;
      }
      if (this.#host.harness.layerStateStore.isDisabled?.(view.id, layer.id)) {
        return false;
      }
      if (view.id === owner.id) {
        break;
      }
    }
    return true;
  }

  private async loadLayers(
    load: NamespaceLoad,
    layers: ReadonlyArray<ContextLayer>,
  ): Promise<void> {
    const { ctx, entry, leased } = load;
    try {
      for (const layer of layers) {
        await this.loadLayer(load, ctx.baseLayer(layer));
      }
    } finally {
      const seeded = leased && !ctx.aborted && (await seedNamespaceBaseline(ctx));
      entry.baselinePending ||= seeded;
    }
  }

  private async loadLayer(load: NamespaceLoad, layer: ContextLayer): Promise<void> {
    const { ctx, owner, entry, leased } = load;
    const before = leased && owner.isolateNamespaces ? await snapshotNamespace(ctx) : undefined;
    try {
      await initLayers({
        layers: [
          layer,
        ],
        ctx: load.exec,
        storage: load.storage,
        store: this.#host.storeFor(ctx),
        keep: true,
        readOnly: leased,
        guard: leased ? ctx.layerWriterGuard() : undefined,
        active: () => !ctx.aborted,
      });
      if (ctx.aborted) {
        throw new NoeticErrorImpl({
          kind: 'cancelled',
          reason: ctx.abortReason ?? 'context aborted',
        });
      }
      entry.layers.set(layer.id, layer);
    } catch (error) {
      if (before) {
        await rewindNamespaceState(ctx, before);
      }
      throw error;
    }
  }

  private async saveBaseline(ctx: ContextImpl): Promise<void> {
    if (await this.#host.saveCheckpoint(ctx.checkpointOwner())) {
      return;
    }
    await ctx.ledger?.verifyHeld();
    throw new NoeticErrorImpl({
      kind: 'ledger_write_failed',
      executionId: rootIdOf(ctx),
      path: 'snapshot',
      cause: new Error('The named layer baseline could not be saved.'),
    });
  }
}

//#endregion
