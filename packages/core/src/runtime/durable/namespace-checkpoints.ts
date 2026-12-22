import type { LayerStateStore, RecallCache } from '@noetic-tools/context';
import {
  contextToExecCtx,
  createScopedStorage,
  dropLayerRecall,
  dropLineage,
  layerStateId,
  lineageKey,
  resolveScopeKey,
  snapshotLayerRead,
  storageGetMany,
} from '@noetic-tools/context';
import type { Context, StorageAdapter, StorageGuard } from '@noetic-tools/types';
import { frameworkCast, NoeticErrorImpl } from '@noetic-tools/types';
import type { CheckpointSnapshot } from '../../types/checkpoint';
import { harnessInternal } from '../../util/harness-internals';
import { jsonCopy } from '../../util/json';
import type { NamespaceCommit } from '../context-impl';
import { ContextImpl, collectContextTree, mergeNamespaceCommit, rootIdOf } from '../context-impl';
import { createInMemoryStorage } from '../in-memory-storage';
import { wrapLayerStoreForCassette } from './cassette-helpers';
import type { StepLedgerEntry } from './step-ledger';

type NamespaceState = NonNullable<StepLedgerEntry['namespaceState']>;

/** Restore the root's layer state and the snapshots of any unfinished children. */
export function restoreNamespaces(
  ctx: ContextImpl,
  store: LayerStateStore,
  snapshot: CheckpointSnapshot,
): void {
  ctx.savedChildNamespaces = snapshot.childNamespaces;
  if (snapshot.layerNamespaces) {
    const state = {
      layers: snapshot.layerNamespaces,
    };
    for (const [name, commit] of committedLayers(
      state,
      (key) => snapshot.namespaceMarks?.[key] ?? -1,
    )) {
      applyLayers({
        ctx,
        name,
        commit,
        store,
      });
    }
  }
}

export function namespaceStateOf(commits: ReadonlyMap<string, NamespaceCommit>): NamespaceState {
  const layers = Object.fromEntries(
    [
      ...commits,
    ].map(([name, commit]) => [
      `:${name}`,
      commit.layers,
    ]),
  );
  const storage = Object.fromEntries(
    [
      ...commits.values(),
    ].flatMap((commit) => Object.entries(commit.storage ?? {})),
  );
  const marks = Object.fromEntries(
    [
      ...commits,
    ].flatMap(([name, commit]) =>
      commit.seq < 0
        ? []
        : [
            [
              `:${name}`,
              commit.seq,
            ],
          ],
    ),
  );
  const targets = Object.fromEntries(
    [
      ...commits,
    ].flatMap(([name, commit]) =>
      commit.targets?.length
        ? [
            [
              `:${name}`,
              commit.targets,
            ],
          ]
        : [],
    ),
  );
  return {
    layers,
    ...(Object.keys(storage).length && {
      storage,
    }),
    ...(Object.keys(targets).length && {
      targets,
    }),
    ...(Object.keys(marks).length && {
      marks,
    }),
  };
}

/** These children share the root ledger, so they resume at the same dispatch path. */
export function childNamespaces(ctx: ContextImpl): CheckpointSnapshot['childNamespaces'] {
  const saved = {
    ...ctx.savedChildNamespaces,
  };
  for (const child of collectContextTree(ctx)) {
    if (
      child instanceof ContextImpl &&
      child !== ctx &&
      child.isolateNamespaces &&
      child.ledger === ctx.ledger &&
      child.namespaceCommits.size
    ) {
      saved[JSON.stringify(child.dispatchPath())] = namespaceStateOf(child.namespaceCommits);
    }
  }
  return Object.keys(saved).length ? saved : undefined;
}

function layerStoreOf(ctx: ContextImpl): LayerStateStore | undefined {
  if (!('layerStateStore' in ctx.harness)) {
    return undefined;
  }
  const raw = frameworkCast<LayerStateStore>(ctx.harness.layerStateStore);
  return wrapLayerStoreForCassette(raw, ctx);
}

function storageSuffix(name: string): string {
  return '/' + encodeURIComponent(JSON.stringify(name));
}

function namespaceStorageRecord(
  storage: NamespaceState['storage'],
  name: string,
): NamespaceState['storage'] {
  return (
    storage &&
    Object.fromEntries(Object.entries(storage).filter(([key]) => key.endsWith(storageSuffix(name))))
  );
}

type NamespaceValues = Omit<NamespaceCommit, 'seq'>;

interface CopiedLayers {
  layers: NamespaceCommit['layers'];
  targets: NonNullable<NamespaceCommit['targets']>;
}

/** Copy a namespace's layer state, and name where a leased writer publishes each layer. */
function copyLayers(ctx: ContextImpl, name: string, record: boolean): CopiedLayers {
  const owner = ctx.namespaceOwner();
  const store = layerStoreOf(ctx);
  const namespace = owner.layerNamespaces.get(name);
  const leased = ctx.ledger?.writerTerm !== undefined;
  const layers: CopiedLayers['layers'] = [];
  const targets: CopiedLayers['targets'] = [];
  if (!store || !namespace) {
    return {
      layers,
      targets,
    };
  }
  const key = layerStateId({
    id: owner.id,
    contextNamespace: name,
    namespaceBoundaryId: owner.namespaceBoundaryId,
  });
  const exec = contextToExecCtx(ctx);
  for (const [id, layer] of namespace.layers) {
    const state = store.get(key, id);
    if (state === undefined && !store.has?.(key, id)) {
      continue;
    }
    const saved = leased ? structuredClone(state) : snapshotLayerRead(state);
    layers.push([
      id,
      {
        state: saved,
      },
    ]);
    if (record && !leased && saved !== state) {
      store.set(key, id, saved);
    }
    if (leased && layer && layer.scope !== 'execution') {
      targets.push([
        id,
        resolveScopeKey(layer.scope, exec),
      ]);
    }
  }
  return {
    layers,
    targets,
  };
}

async function namespaceValues(
  ctx: ContextImpl,
  name: string,
  record = false,
): Promise<NamespaceValues> {
  const owner = ctx.namespaceOwner();
  const backing = owner.namespaceStorage;
  // Copy every layer before the first await so late hooks cannot change the receipt.
  const { layers, targets } = copyLayers(ctx, name, record);
  if (backing && record && targets.length) {
    // A closed child layer can reopen by reading its private storage.
    await writeTargets({
      storage: backing,
      name,
      values: {
        layers,
        targets,
      },
      guard: ctx.layerWriterGuard(),
    });
  }
  const storage =
    backing &&
    Object.fromEntries(
      await storageGetMany(
        backing,
        (await backing.list('layer-contexts/')).filter((key) => key.endsWith(storageSuffix(name))),
      ),
    );
  return {
    layers,
    storage,
    targets: owner.isolateNamespaces ? undefined : targets,
  };
}

type NamespaceSnapshot = {
  values: NamespaceValues;
  restore?: () => void;
};

/** A leased step rolls back to a copy that its pending hooks cannot reach. */
export async function snapshotNamespace(ctx: ContextImpl): Promise<NamespaceSnapshot | undefined> {
  const name = ctx.contextNamespace;
  if (name === undefined) {
    return undefined;
  }
  const values = await namespaceValues(ctx, name);
  if (ctx.ledger?.writerTerm !== undefined) {
    return {
      values: structuredClone(values),
    };
  }
  // In-memory layers can use identity-bearing state such as Map keys.
  const undo: UndoLog = new Map();
  saveLive(values, undo);
  return {
    values,
    restore: () => {
      for (const restore of undo.values()) {
        restore();
      }
    },
  };
}

/** What puts each live value back as it was, by the value it restores. */
type UndoLog = Map<object, () => void>;

/** Log how to undo every change to `value` and what it reaches, keeping each object's identity. */
function saveLive(value: unknown, undo: UndoLog): void {
  if (value === null || typeof value !== 'object' || undo.has(value)) {
    return;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto === Map.prototype) {
    saveMap(frameworkCast<Map<unknown, unknown>>(value), undo);
    return;
  }
  if (proto === Set.prototype) {
    saveSet(frameworkCast<Set<unknown>>(value), undo);
    return;
  }
  if (proto === Date.prototype) {
    const date = frameworkCast<Date>(value);
    const time = date.getTime();
    undo.set(date, () => {
      date.setTime(time);
    });
    return;
  }
  if (proto === Object.prototype || proto === null || proto === Array.prototype) {
    saveFields(value, undo);
  }
}

function saveMap(map: Map<unknown, unknown>, undo: UndoLog): void {
  const entries = [
    ...map,
  ];
  undo.set(map, () => {
    map.clear();
    for (const [key, row] of entries) {
      map.set(key, row);
    }
  });
  for (const [key, row] of entries) {
    saveLive(key, undo);
    saveLive(row, undo);
  }
}

function saveSet(set: Set<unknown>, undo: UndoLog): void {
  const entries = [
    ...set,
  ];
  undo.set(set, () => {
    set.clear();
    for (const row of entries) {
      set.add(row);
    }
  });
  for (const row of entries) {
    saveLive(row, undo);
  }
}

function saveFields(value: object, undo: UndoLog): void {
  const fields = Object.getOwnPropertyDescriptors(value);
  undo.set(value, () => {
    for (const key of Reflect.ownKeys(value)) {
      if (!Object.hasOwn(fields, key)) {
        Reflect.deleteProperty(value, key);
      }
    }
    Object.defineProperties(value, fields);
  });
  for (const key of Reflect.ownKeys(fields)) {
    const field = Reflect.get(fields, key);
    if ('value' in field) {
      saveLive(field.value, undo);
    }
  }
}

/** Composite steps carry committed outputs, so they never sample a sibling's open writer. */
export async function recordNamespaceState(ctx: ContextImpl): Promise<NamespaceState | undefined> {
  const commits = new Map(ctx.namespaceStates());
  const name = ctx.contextNamespace;
  if (name !== undefined) {
    commits.set(name, {
      seq: -1,
      layers: [],
    });
    const copy = jsonCopy(await namespaceValues(ctx, name, true));
    if (copy.ok) {
      commits.set(name, {
        ...frameworkCast<NamespaceValues>(copy.value),
        seq: -1,
      });
    }
  }
  if (!commits.size) {
    return undefined;
  }
  const owner = ctx.namespacePath();
  return {
    ...namespaceStateOf(commits),
    owner,
  };
}

function committedLayers(state: NamespaceState, seq: (key: string) => number) {
  return Object.entries(state.layers).map(([key, layers]) => {
    const name = key.slice(1);
    return [
      name,
      {
        seq: seq(key),
        layers,
        storage: namespaceStorageRecord(state.storage, name),
        targets: state.targets?.[key],
      },
    ] as const;
  });
}

/** Save newly loaded layer state before a model or hook can move it forward. */
export async function seedNamespaceBaseline(ctx: ContextImpl): Promise<boolean> {
  const name = ctx.contextNamespace;
  const state = await recordNamespaceState(ctx);
  if (name === undefined || !state) {
    return false;
  }
  const owner = ctx.namespaceOwner();
  const prior = owner.namespaceCommits.get(name);
  const rows = state.layers[`:${name}`] ?? [];
  const known = new Set(prior?.layers.map(([id]) => id));
  const added = rows.filter(([id]) => !known.has(id));
  if (prior && added.length === 0) {
    return false;
  }
  owner.namespaceCommits.set(name, {
    seq: prior?.seq ?? -1,
    layers: [
      ...(prior?.layers ?? []),
      ...added,
    ],
    storage: state.storage ?? prior?.storage,
  });
  return true;
}

export function markNamespaceState(ctx: ContextImpl, state: NamespaceState, seq: number): void {
  const owner = ctx.namespaceOwner();
  for (const [name, commit] of committedLayers(state, (key) => state.marks?.[key] ?? seq)) {
    ctx.carryNamespace(name, commit);
    owner.namespaceCommits.set(
      name,
      mergeNamespaceCommit(owner.namespaceCommits.get(name), commit),
    );
  }
}

/** Publish only state from a completed leaf. A composite carries its descendants' receipts. */
export async function publishNamespaceState(
  ctx: ContextImpl,
  state: NamespaceState,
): Promise<void> {
  const store = layerStoreOf(ctx);
  for (const [name, commit] of committedLayers(state, () => 0)) {
    if (name === ctx.contextNamespace) {
      await writeNamespaceTargets(ctx, name, commit);
      if (store && ctx.ledger?.writerTerm !== undefined) {
        applyLayers({
          ctx: ctx.namespaceOwner(),
          name,
          commit: structuredClone(commit),
          store,
          remember: false,
        });
      }
    }
  }
}

async function writeNamespaceTargets(
  ctx: ContextImpl,
  name: string,
  commit: NamespaceCommit,
): Promise<void> {
  if (!commit.targets?.length || ctx.ledger?.writerTerm === undefined) {
    return;
  }
  const { storage } = frameworkCast<{
    storage?: StorageAdapter;
  }>(ctx.harness.config);
  if (!storage?.swapGuarded) {
    return;
  }
  const guard = ctx.writerGuard();
  try {
    await writeTargets({
      storage,
      name,
      values: commit,
      guard,
    });
  } catch (error) {
    await ctx.ledger.verifyHeld();
    throw new NoeticErrorImpl({
      kind: 'ledger_write_failed',
      executionId: rootIdOf(ctx),
      path: 'named layer state',
      cause: error instanceof Error ? error : new Error(String(error)),
    });
  }
}

async function writeTargets({
  storage,
  name,
  values: { layers, targets },
  guard,
}: {
  storage: StorageAdapter;
  name: string;
  values: NamespaceValues;
  guard: StorageGuard;
}): Promise<void> {
  const rows = new Map(layers);
  for (const [id, key] of targets ?? []) {
    const scoped = createScopedStorage(storage, id, {
      key,
      namespace: name,
      guard,
    });
    const state = rows.get(id)?.state;
    if (state === undefined) {
      await scoped.delete('state');
    } else {
      await scoped.set('state', state);
    }
  }
}

function applyLayers({
  ctx,
  name,
  commit,
  store,
  remember = true,
}: {
  ctx: ContextImpl;
  name: string;
  commit: NamespaceCommit;
  store: LayerStateStore;
  remember?: boolean;
}): void {
  const previous = ctx.layerNamespaces.get(name) ?? {
    layers: new Map(),
  };
  const id = layerStateId({
    id: ctx.id,
    contextNamespace: name,
    namespaceBoundaryId: ctx.namespaceBoundaryId,
  });
  const kept = new Map(commit.layers);
  for (const layer of previous.layers.keys()) {
    if (!kept.has(layer)) {
      store.drop?.(id, layer);
      previous.layers.delete(layer);
    }
  }
  for (const [layer, { state }] of commit.layers) {
    if (!previous.layers.has(layer)) {
      previous.layers.set(layer, undefined);
    }
    store.set(id, layer, remember ? structuredClone(state) : state);
  }
  ctx.layerNamespaces.set(name, previous);
  if (remember) {
    ctx.namespaceCommits.set(name, commit);
  }
}

/** A ledger record can be newer than the checkpoint that restored the turn. */
export async function replayNamespaceState(
  ctx: ContextImpl,
  state: NamespaceState,
  seq: number,
): Promise<void> {
  const store = layerStoreOf(ctx);
  if (!store) {
    return;
  }
  for (const [name, incoming] of committedLayers(state, (key) => state.marks?.[key] ?? seq)) {
    ctx.carryNamespace(name, incoming);
    const replay = () => applyAcceptedNamespace(ctx, name, incoming);
    if (ctx.contextNamespace === name) {
      await replay();
    } else {
      await ctx.writeNamespace(name, replay);
    }
  }
}

async function applyAcceptedNamespace(
  ctx: ContextImpl,
  name: string,
  incoming: NamespaceCommit,
): Promise<void> {
  const owner = ctx.namespaceOwner();
  const prior = owner.namespaceCommits.get(name);
  const commit = mergeNamespaceCommit(prior, incoming);
  const store = layerStoreOf(ctx);
  if (prior === commit || !store) {
    return;
  }
  if (prior?.seq !== commit.seq) {
    await writeNamespaceTargets(ctx, name, commit);
  }
  applyLayers({
    ctx: owner,
    name,
    commit,
    store,
  });
  await putChildRows(owner, name, structuredClone(commit.storage));
}

/** Recover accepted state before a fresh same-name writer can pass replaying siblings. */
export async function loadAcceptedNamespace(ctx: ContextImpl): Promise<void> {
  const { contextNamespace: name, ledger } = ctx;
  if (name === undefined || !ledger) {
    return;
  }
  const owner = ctx.namespaceOwner();
  const path = ctx.namespacePath();
  const key = `:${name}`;
  let latest = owner.namespaceCommits.get(name);
  for (const [seq, entry] of ledger.acceptedHistory()) {
    const state = entry.namespaceState;
    const layers = state?.layers[key];
    if (!state || !layers || state.owner !== path) {
      continue;
    }
    latest = mergeNamespaceCommit(latest, {
      seq: state.marks?.[key] ?? seq,
      layers,
      storage: namespaceStorageRecord(state.storage, name),
      targets: state.targets?.[key],
    });
  }
  if (latest) {
    await applyAcceptedNamespace(ctx, name, latest);
  }
}

/** A handled failure may release the namespace to another branch in this turn. */
export async function rewindNamespaceState(
  ctx: ContextImpl,
  snapshot: NamespaceSnapshot | undefined,
): Promise<void> {
  const name = ctx.contextNamespace;
  const store = layerStoreOf(ctx);
  if (name === undefined || !snapshot || !store) {
    return;
  }
  const owner = ctx.namespaceOwner();
  if (!owner.layerNamespaces.has(name)) {
    return;
  }
  snapshot.restore?.();
  const commit = {
    ...(snapshot.restore ? snapshot.values : structuredClone(snapshot.values)),
    seq: -1,
  };
  clearNamedRecall(ctx);
  applyLayers({
    ctx: owner,
    name,
    commit,
    store,
    remember: false,
  });
  await store.flush?.(layerStateId(ctx));
  if (owner.namespaceStorage) {
    await putChildRows(owner, name, commit.storage ?? {});
  }
}

/** Remove the speculative view before another turn can reuse its cached recall. */
export function clearNamedRecall(ctx: ContextImpl): void {
  const exec = contextToExecCtx(ctx);
  const cache = harnessInternal<(ctx: Context) => RecallCache>(
    ctx.harness,
    'recallCacheFor',
  )?.(ctx);
  if (cache) {
    for (const layer of ctx.layers ?? []) {
      dropLayerRecall(cache, exec, layer);
    }
  }
  if (ctx.harness.contextCache) {
    dropLineage(ctx.harness.contextCache, lineageKey(exec));
  }
}

async function putChildRows(
  ctx: ContextImpl,
  name: string,
  rows: NamespaceCommit['storage'],
): Promise<void> {
  if (!rows || !ctx.isolateNamespaces) {
    return;
  }
  ctx.namespaceStorage ??= createInMemoryStorage({
    swap: true,
  });
  const backing = ctx.namespaceStorage;
  const removed = (await backing.list('layer-contexts/')).filter(
    (key) => key.endsWith(storageSuffix(name)) && !Object.hasOwn(rows, key),
  );
  await Promise.all([
    ...removed.map((key) => backing.delete(key)),
    ...Object.entries(rows).map(([key, value]) => backing.set(key, value)),
  ]);
}

export async function restoreChildNamespaces(
  ctx: ContextImpl,
  store: LayerStateStore,
): Promise<void> {
  const root = ctx.checkpointOwner();
  const key = JSON.stringify(ctx.dispatchPath());
  const saved = root.savedChildNamespaces?.[key];
  if (!saved) {
    return;
  }
  for (const [name, commit] of committedLayers(saved, (key) => saved.marks?.[key] ?? -1)) {
    applyLayers({
      ctx,
      name,
      commit,
      store,
    });
  }
  if (saved.storage) {
    const backing = createInMemoryStorage({
      swap: true,
    });
    await Promise.all(
      Object.entries(saved.storage).map(([key, value]) => backing.set(key, structuredClone(value))),
    );
    ctx.namespaceStorage = backing;
  }
  delete root.savedChildNamespaces?.[key];
}

/** Another branch can checkpoint after this child unwinds and before it is resumed. */
export function keepChildNamespaces(ctx: ContextImpl): void {
  const root = ctx.checkpointOwner();
  if (root !== ctx && ctx.namespaceCommits.size) {
    root.savedChildNamespaces ??= {};
    root.savedChildNamespaces[JSON.stringify(ctx.dispatchPath())] = namespaceStateOf(
      ctx.namespaceCommits,
    );
  }
}
