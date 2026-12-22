import type { RecallCache } from '@noetic-tools/context';
import { dropLayerRecall, layerStateId } from '@noetic-tools/context';
import { frameworkCast } from '@noetic-tools/types';
import { ContextImpl } from '../runtime/context-impl';
import { watchLayerPlans } from '../runtime/layer-plans';
import { harnessInternal } from '../util/harness-internals';
import type { LayerStateStore } from './action-deps';
import {
  contextToExecCtx,
  disposeLayers,
  initLayers,
  lineageKey,
  resolveLayerTools,
  unpinLayers,
} from './action-deps';
import { isContextConfig } from './action-tools';
import type {
  Context,
  ContextData,
  ContextLayer,
  ExecuteStepFn,
  StepWithContext,
  StorageAdapter,
  Tool,
} from './action-types';
import { deduplicateTools } from './collect-tools';

function resolveLayers<TContext, I, O>(step: StepWithContext<TContext, I, O>): ContextLayer[] {
  if (isContextConfig(step.context)) {
    return [
      ...step.context.layers,
    ];
  }
  return step.context;
}

function mergeLayers(
  existing: ContextLayer[] | undefined,
  provided: ContextLayer[],
): ContextLayer[] {
  if (!existing || existing.length === 0) {
    return provided;
  }

  // Provided layers override existing layers with the same id (like nested React context)
  const providedIds = new Set(provided.map((l) => l.id));
  const kept = existing.filter((l) => !providedIds.has(l.id));
  return [
    ...kept,
    ...provided,
  ];
}

type LayeredContext = Context<ContextData> & {
  layers?: ContextLayer[];
  unifiedTools?: ReadonlyArray<Tool>;
};

/** Adds the tools `layers` provide to the unified tool set, when the context has one. */
function addLayerTools(ctx: LayeredContext, layers: ContextLayer[]): void {
  if (!ctx.unifiedTools || layers.length === 0) {
    return;
  }
  const layerTools = resolveLayerTools(layers, ctx.harness, ctx);
  if (layerTools.length > 0) {
    ctx.unifiedTools = deduplicateTools([
      ...ctx.unifiedTools,
      ...layerTools,
    ]);
  }
}

/** Removes the prompt-cache pins of `layers` under each of `lineages`. */
function dropLayerPins(
  ctx: LayeredContext,
  layers: ContextLayer[],
  lineages: Iterable<string>,
): void {
  const cache = ctx.harness.contextCache;
  if (!cache || layers.length === 0) {
    return;
  }
  for (const key of lineages) {
    unpinLayers(cache, key, layers);
  }
}

export interface ExecuteWithContextOpts {
  /** Store holding layer state; without it the provided layers are not initialized or disposed. */
  layerStore?: LayerStateStore;
  /** Backing storage for layer `init`; without it `init` is skipped, as at the harness root. */
  storage?: StorageAdapter;
}

/**
 * Executes a withContext step by attaching context layers to the current
 * context without creating an isolated child context.
 *
 * Unlike spawn, withContext does not create a new itemLog or clone state.
 * Events flow through to the parent in real-time.
 *
 * Layers whose ids the parent does not already have are scoped to the
 * boundary: their `init` runs on entry, and on exit their `dispose` runs,
 * their state is dropped, and their prompt-cache pins are removed so their
 * output does not replay into later model calls. A provided layer that
 * overrides a parent layer of the same id shares that id's state slot, so it
 * is neither initialized nor disposed here.
 */
export async function executeWithContext<TContext, I, O>(
  step: StepWithContext<TContext, I, O>,
  input: I,
  ctx: Context<TContext>,
  executeStep: ExecuteStepFn,
  opts?: ExecuteWithContextOpts,
): Promise<O> {
  const baseCtx = frameworkCast<LayeredContext>(ctx);
  const previousLayers = baseCtx.layers;
  const previousUnifiedTools = baseCtx.unifiedTools;
  const newLayers = resolveLayers(step);
  const mergedLayers = mergeLayers(previousLayers, newLayers);
  const parentIds = new Set((previousLayers ?? []).map((l) => l.id));
  const scopedLayers = newLayers.filter((l) => !parentIds.has(l.id));

  // Attach layers to the current context (no isolation)
  baseCtx.layers = mergedLayers;

  addLayerTools(baseCtx, newLayers);

  const layerStore = opts?.layerStore;
  const execCtx = contextToExecCtx(baseCtx);
  const scoped =
    layerStore && ctx instanceof ContextImpl && newLayers.length > 0
      ? ctx.holdScopedLayers(scopedLayers, previousLayers ?? [])
      : undefined;
  try {
    if (layerStore && opts?.storage && scopedLayers.length > 0) {
      watchLayerPlans(baseCtx, scopedLayers);
      await initLayers({
        layers: scopedLayers,
        ctx: execCtx,
        storage: opts.storage,
        store: layerStore,
      });
    }
    return await executeStep<TContext, I, O>(step.child, input, ctx);
  } finally {
    // Restore previous layers and unified tools so siblings are not affected
    baseCtx.layers = previousLayers;
    baseCtx.unifiedTools = previousUnifiedTools;
    if (layerStore && scopedLayers.length > 0) {
      await disposeLayers({
        layers: scopedLayers,
        ctx: execCtx,
        store: layerStore,
        scoped: true,
      });
    }
    const done = scoped?.release();
    if (layerStore && done?.size && ctx instanceof ContextImpl) {
      await Promise.all(
        [
          ...done,
        ].map(([name, ids]) =>
          disposeNamedLayers({
            ctx,
            name,
            ids,
            store: layerStore,
          }),
        ),
      );
    }
    dropLayerPins(baseCtx, scopedLayers, [
      lineageKey(execCtx),
      ...(scoped?.lineages ?? []),
    ]);
  }
}

async function disposeNamedLayers({
  ctx,
  name,
  ids,
  store,
}: {
  ctx: ContextImpl;
  name: string;
  ids: ReadonlySet<string>;
  store: LayerStateStore;
}): Promise<void> {
  const owner = ctx.namespaceOwner();
  const entry = owner.layerNamespaces.get(name);
  if (
    !entry ||
    ![
      ...ids,
    ].some((id) => entry.layers.has(id))
  ) {
    return;
  }
  const dispose = ctx.writeNamespace(name, async () => {
    if (owner.layerNamespaces.get(name) !== entry) {
      return;
    }
    const view = entry.view;
    const stateKey = layerStateId({
      id: owner.id,
      contextNamespace: name,
      namespaceBoundaryId: owner.namespaceBoundaryId,
    });
    const closed = new Set<string>();
    const layers = [
      ...ids,
    ].flatMap((id) => {
      const layer = entry.layers.get(id);
      if (!entry.layers.has(id) || ctx.scopedLayerCount(name, id) > 0) {
        return [];
      }
      entry.layers.delete(id);
      closed.add(id);
      if (!layer || !view) {
        store.drop?.(stateKey, id);
        return [];
      }
      return [
        layer,
      ];
    });
    if (closed.size) {
      ctx.closeNamespaceLayers(name, closed);
    }
    if (!view || layers.length === 0) {
      return;
    }
    const exec = contextToExecCtx(view);
    const cache = harnessInternal<(ctx: Context) => RecallCache>(
      view.harness,
      'recallCacheFor',
    )?.(view);
    if (cache) {
      for (const layer of layers) {
        dropLayerRecall(cache, exec, layer);
      }
    }
    await disposeLayers({
      layers,
      ctx: exec,
      store,
      scoped: true,
    });
  });
  if (entry.view?.aborted) {
    void dispose.catch((error: unknown) => {
      console.warn(`[noetic] context '${name}' scope cleanup failed:`, error);
    });
  } else {
    await dispose;
  }
}
