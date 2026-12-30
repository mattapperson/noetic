/**
 * Crash-safe compaction helpers for open graphs (`GraphRecords`).
 *
 * Deletes cleared marks and pruned trail stubs BEFORE deleting tombstones (`gone:`) so any
 * mid-sweep crash resumes deterministically from `GraphRecord.pending.compact` with zero
 * orphaned keys. Every delete uses atomic `deleteIf` when the storage adapter provides it.
 */

import { storageGetMany } from '@noetic-tools/context';
import type {
  OpenGraphRetention,
  PathsReceipt,
  StorageAdapter,
  StorageGuard,
} from '@noetic-tools/types';
import { z } from 'zod';
import { isBeneath } from './durable/parking';
import { stepTrailPrefix } from './durable/step-ledger';
import type { PathRecord, PathRecords } from './path-records';
import { clearedPrefix, pathPrefix } from './path-records';
import { isNoRecord } from './stored-record';

//#region Types

export type CompactionStats = NonNullable<PathsReceipt['compacted']>;

export interface CompactOp {
  readonly throughRevision: number;
  readonly beforeMs?: number;
  readonly maxKeys?: number;
}

export interface CompactGraphMeta {
  readonly graph: string;
  readonly nonce?: string;
  readonly revision: number;
  readonly heard?: number;
  readonly compactedRevision?: number;
  readonly lastDropRevision?: number;
  readonly leftovers?: ReadonlyArray<string>;
  readonly declared?: ReadonlyArray<string>;
}

export interface CompactPlace {
  readonly executionId: string;
  readonly graph: string;
}

export interface DroppedEntry {
  readonly callId: string;
  readonly items: Array<{
    readonly key: string;
    readonly raw: unknown;
  }>;
  readonly revision: number;
  readonly at: number;
  readonly isDeclared: boolean;
}

export interface AdditionEntry {
  readonly key: string;
  readonly raw: unknown;
  readonly revision: number;
  readonly at: number;
}

const DroppedEntrySchema = z.object({
  isDone: z.boolean(),
  revision: z.number().optional(),
  at: z.number().optional(),
  isDeclared: z.literal(true).optional(),
  graphNonce: z.string().optional(),
});

const AdditionEntrySchema = z.object({
  hash: z.string(),
  revision: z.number().optional(),
  at: z.number().optional(),
  graphNonce: z.string().optional(),
});

const MadeNonceSchema = z.object({
  graphNonce: z.string().optional(),
});

const TrailPathSchema = z.object({
  path: z.string(),
});

const RecordPlaceSchema = z.object({
  ownerPlace: z.string().optional(),
  place: z.string().optional(),
  position: z.string().optional(),
  code: z.string().optional(),
  sent: z
    .object({
      place: z.string().optional(),
    })
    .optional(),
  madeBy: z
    .object({
      place: z.string().optional(),
    })
    .optional(),
});

const StalePathSchema = z.object({
  addedRevision: z.number().optional(),
  graphNonce: z.string().optional(),
});

//#endregion

//#region Conditional Delete

/**
 * Deletes `key` only when it still holds `prev` (and `guard`, if supplied, holds).
 * Uses `storage.deleteIf` when available; falls back to blind `delete` only on
 * single-process storage without `swap`.
 */
export async function deleteConditional({
  storage,
  key,
  prev,
  guard,
}: {
  storage: StorageAdapter;
  key: string;
  prev: unknown;
  guard?: StorageGuard;
}): Promise<boolean> {
  if (storage.deleteIf) {
    return storage.deleteIf({
      key,
      prev,
      ...(guard && {
        guard,
      }),
    });
  }
  if (storage.swap) {
    return false;
  }
  if (guard && !guard.check(await storage.get<unknown>(guard.key))) {
    return false;
  }
  await storage.delete(key);
  return true;
}

//#endregion

//#region Listing & Selection

function isEarlierRecord(nonce: string | undefined, graphNonce: string | undefined): boolean {
  return graphNonce !== undefined && graphNonce !== nonce;
}

/** Lists active drop tombstones (`gone:` and legacy `dropped:`) for `record`. */
export async function listDroppedEntries({
  storage,
  place,
  record,
  prefixes,
}: {
  storage: StorageAdapter;
  place: CompactPlace;
  record: Pick<CompactGraphMeta, 'nonce'>;
  prefixes: ReadonlyArray<string>;
}): Promise<DroppedEntry[]> {
  const listed = await Promise.all(
    prefixes.map(async (prefix) => ({
      prefix,
      keys: await storage.list(`${prefix}${place.graph}[`),
    })),
  );
  const allKeys = listed.flatMap(({ keys }) => keys);
  if (allKeys.length === 0) {
    return [];
  }
  const raws = await storageGetMany<unknown>(storage, allKeys);
  const byCallId = new Map<
    string,
    {
      items: Array<{
        key: string;
        raw: unknown;
      }>;
      revision: number;
      at: number;
      isDeclared: boolean;
    }
  >();
  for (const { prefix, keys } of listed) {
    for (const key of keys) {
      const raw = raws.get(key);
      const parsed = DroppedEntrySchema.safeParse(raw);
      if (!parsed.success || isEarlierRecord(record.nonce, parsed.data.graphNonce)) {
        continue;
      }
      const callId = key.slice(prefix.length);
      const rev = parsed.data.revision ?? 0;
      const at = parsed.data.at ?? 0;
      const isDeclared = parsed.data.isDeclared === true;
      const existing = byCallId.get(callId);
      if (existing) {
        existing.items.push({
          key,
          raw,
        });
        existing.revision = Math.max(existing.revision, rev);
        existing.at = Math.max(existing.at, at);
        existing.isDeclared ||= isDeclared;
      } else {
        byCallId.set(callId, {
          items: [
            {
              key,
              raw,
            },
          ],
          revision: rev,
          at,
          isDeclared,
        });
      }
    }
  }
  return [
    ...byCallId.entries(),
  ].map(([callId, entry]) => ({
    callId,
    ...entry,
  }));
}

/** Lists active addition receipts under `additionPrefix` for `record`. */
export async function listAdditionEntries(
  storage: StorageAdapter,
  additionPrefix: string,
  record: Pick<CompactGraphMeta, 'nonce'>,
): Promise<AdditionEntry[]> {
  const keys = await storage.list(additionPrefix);
  if (keys.length === 0) {
    return [];
  }
  const raws = await storageGetMany<unknown>(storage, keys);
  const found: AdditionEntry[] = [];
  for (const key of keys) {
    const raw = raws.get(key);
    const parsed = AdditionEntrySchema.safeParse(raw);
    if (!parsed.success || isEarlierRecord(record.nonce, parsed.data.graphNonce)) {
      continue;
    }
    found.push({
      key,
      raw,
      revision: parsed.data.revision ?? 0,
      at: parsed.data.at ?? 0,
    });
  }
  return found;
}

/**
 * Extracts `addedRevision` values and `callId`s of currently live paths of `record`,
 * excluding any uncompacted dropped ghost `PathRecord` superseded by an active tombstone
 * (`tombstone.revision >= (path.addedRevision ?? 0)`).
 */
function livePathsOfGraph({
  place,
  record,
  paths,
  tombstones,
}: {
  place: CompactPlace;
  record: Pick<CompactGraphMeta, 'nonce' | 'compactedRevision' | 'declared'>;
  paths: ReadonlyArray<PathRecord>;
  tombstones: ReadonlyArray<DroppedEntry>;
}): {
  readonly revisions: ReadonlySet<number>;
  readonly callIds: ReadonlySet<string>;
} {
  const compacted = record.compactedRevision ?? 0;
  const declaredSet = new Set(record.declared ?? []);
  const tombstonesByCallId = new Map(
    tombstones.map((entry) => [
      entry.callId,
      entry,
    ]),
  );
  const revisions = new Set<number>();
  const callIds = new Set<string>();
  for (const path of paths) {
    if (
      path.graph !== place.graph ||
      isEarlierRecord(record.nonce, path.graphNonce) ||
      (path.addedRevision !== undefined && path.addedRevision <= compacted)
    ) {
      continue;
    }
    const tombstone = tombstonesByCallId.get(path.callId);
    const isActiveTombstone =
      tombstone !== undefined &&
      (tombstone.isDeclared ||
        declaredSet.has(tombstone.callId) ||
        !(compacted > 0 && tombstone.revision <= compacted));
    const isDroppedGhost =
      isActiveTombstone &&
      (path.addedRevision === undefined || path.addedRevision <= tombstone.revision);
    if (isDroppedGhost) {
      continue;
    }
    callIds.add(path.callId);
    if (path.addedRevision !== undefined) {
      revisions.add(path.addedRevision);
    } else if (path.node !== undefined) {
      revisions.add(0);
    }
  }
  return {
    revisions,
    callIds,
  };
}

function filterEligibleTombstones(opts: {
  tombstones: ReadonlyArray<DroppedEntry>;
  throughRevision: number;
  beforeMs: number | undefined;
  leftoverSet: ReadonlySet<string>;
  declaredSet: ReadonlySet<string>;
  hasDeclared: boolean;
  noteRetained: (rev: number) => void;
}): DroppedEntry[] {
  const {
    tombstones,
    throughRevision,
    beforeMs,
    leftoverSet,
    declaredSet,
    hasDeclared,
    noteRetained,
  } = opts;
  const eligible: DroppedEntry[] = [];
  for (const entry of tombstones) {
    if (entry.isDeclared || declaredSet.has(entry.callId)) {
      continue;
    }
    // Pre-upgrade records (`declared === undefined`) defer legacy revision-0 tombstones until `open()`.
    if ((!hasDeclared && entry.revision === 0) || leftoverSet.has(entry.callId)) {
      noteRetained(entry.revision);
      continue;
    }
    if (entry.revision > throughRevision) {
      continue;
    }
    if (beforeMs === undefined || entry.at <= beforeMs) {
      eligible.push(entry);
    } else {
      noteRetained(entry.revision);
    }
  }
  return eligible;
}

function filterEligibleAdditions(opts: {
  additions: ReadonlyArray<AdditionEntry>;
  throughRevision: number;
  beforeMs: number | undefined;
  liveRevisions: ReadonlySet<number>;
  noteRetained: (rev: number) => void;
}): AdditionEntry[] {
  const { additions, throughRevision, beforeMs, liveRevisions, noteRetained } = opts;
  const eligible: AdditionEntry[] = [];
  for (const entry of additions) {
    if (liveRevisions.has(entry.revision)) {
      noteRetained(entry.revision);
      continue;
    }
    if (entry.revision > throughRevision) {
      continue;
    }
    if (beforeMs === undefined || entry.at <= beforeMs) {
      eligible.push(entry);
    } else {
      noteRetained(entry.revision);
    }
  }
  return eligible;
}

type CombinedCandidate =
  | {
      readonly kind: 'tombstone';
      readonly item: DroppedEntry;
    }
  | {
      readonly kind: 'addition';
      readonly item: AdditionEntry;
    };

function revisionAlignedCut(
  combined: ReadonlyArray<CombinedCandidate>,
  maxKeys: number,
  canGuardWrites: boolean,
): number {
  if (canGuardWrites) {
    return maxKeys;
  }
  const splitRev = combined[maxKeys - 1]?.item.revision;
  if (splitRev === undefined || combined[maxKeys]?.item.revision !== splitRev) {
    return maxKeys;
  }
  const beforeSplit = combined.findIndex((entry) => entry.item.revision === splitRev);
  if (beforeSplit > 0) {
    return beforeSplit;
  }
  let cut = maxKeys;
  while (cut < combined.length && combined[cut]?.item.revision === splitRev) {
    cut += 1;
  }
  return cut;
}

function applyMaxKeysLimit(opts: {
  eligibleTombstones: DroppedEntry[];
  eligibleAdditions: AdditionEntry[];
  maxKeys: number | undefined;
  canGuardWrites: boolean;
  noteRetained: (rev: number) => void;
}): {
  selectedTombstones: DroppedEntry[];
  selectedAdditions: AdditionEntry[];
} {
  const { eligibleTombstones, eligibleAdditions, maxKeys, canGuardWrites, noteRetained } = opts;
  if (maxKeys === undefined || eligibleTombstones.length + eligibleAdditions.length <= maxKeys) {
    return {
      selectedTombstones: eligibleTombstones,
      selectedAdditions: eligibleAdditions,
    };
  }
  const combined: CombinedCandidate[] = [
    ...eligibleTombstones.map((item) => ({
      kind: 'tombstone' as const,
      item,
    })),
    ...eligibleAdditions.map((item) => ({
      kind: 'addition' as const,
      item,
    })),
  ].sort((a, b) => a.item.revision - b.item.revision || a.item.at - b.item.at);
  const cut = revisionAlignedCut(combined, maxKeys, canGuardWrites);
  for (const deferred of combined.slice(cut)) {
    noteRetained(deferred.item.revision);
  }
  const chosen = combined.slice(0, cut);
  return {
    selectedTombstones: chosen
      .filter((entry) => entry.kind === 'tombstone')
      .map((entry) => entry.item),
    selectedAdditions: chosen
      .filter((entry) => entry.kind === 'addition')
      .map((entry) => entry.item),
  };
}

/** Selects eligible tombstones and additions respecting `throughRevision`, `beforeMs`, `leftovers`, `declared`, `liveRevisions`, `canGuardWrites`, and `maxKeys`. */
function selectBatch({
  tombstones,
  additions,
  liveRevisions,
  canGuardWrites,
  op,
  record,
}: {
  tombstones: ReadonlyArray<DroppedEntry>;
  additions: ReadonlyArray<AdditionEntry>;
  liveRevisions: ReadonlySet<number>;
  canGuardWrites: boolean;
  op: CompactOp;
  record: CompactGraphMeta;
}): {
  selectedTombstones: DroppedEntry[];
  selectedAdditions: AdditionEntry[];
  effectiveThroughRevision: number;
} {
  const { throughRevision, beforeMs, maxKeys } = op;
  const prevCompacted = record.compactedRevision ?? 0;
  let earliestRetained: number | undefined;
  const noteRetained = (rev: number): void => {
    if (rev <= throughRevision) {
      earliestRetained = earliestRetained === undefined ? rev : Math.min(earliestRetained, rev);
    }
  };
  for (const rev of liveRevisions) {
    noteRetained(rev);
  }

  let eligibleTombstones = filterEligibleTombstones({
    tombstones,
    throughRevision,
    beforeMs,
    leftoverSet: new Set(record.leftovers ?? []),
    declaredSet: new Set(record.declared ?? []),
    hasDeclared: record.declared !== undefined,
    noteRetained,
  });
  let eligibleAdditions = filterEligibleAdditions({
    additions,
    throughRevision,
    beforeMs,
    liveRevisions,
    noteRetained,
  });

  if (!canGuardWrites && earliestRetained !== undefined) {
    const maxSafeRevision = Math.max(prevCompacted, earliestRetained - 1);
    eligibleTombstones = eligibleTombstones.filter((entry) => entry.revision <= maxSafeRevision);
    eligibleAdditions = eligibleAdditions.filter((entry) => entry.revision <= maxSafeRevision);
  }

  const { selectedTombstones, selectedAdditions } = applyMaxKeysLimit({
    eligibleTombstones,
    eligibleAdditions,
    maxKeys,
    canGuardWrites,
    noteRetained,
  });
  const effectiveThroughRevision =
    earliestRetained !== undefined
      ? Math.max(prevCompacted, Math.min(throughRevision, earliestRetained - 1))
      : Math.max(prevCompacted, throughRevision);

  return {
    selectedTombstones,
    selectedAdditions,
    effectiveThroughRevision,
  };
}

//#endregion

//#region Sweeping

function ownerCallIdOf(
  candidate: string,
  callIds: ReadonlyArray<string>,
  compactedSet: ReadonlySet<string>,
): string | undefined {
  if (compactedSet.has(candidate)) {
    return candidate;
  }
  return callIds.find((callId) => isBeneath(candidate, callId));
}

async function deleteDirectPathMarks(opts: {
  storage: StorageAdapter;
  paths: PathRecords;
  executionId: string;
  record: CompactGraphMeta;
  revisionByCallId: ReadonlyMap<string, number>;
  callIds: ReadonlyArray<string>;
  guard: StorageGuard;
  isPending: () => Promise<boolean>;
  failedCallIds: Set<string>;
  tryDeleteSubKey: (key: string, prev: unknown, ownerCallId: string) => Promise<boolean>;
}): Promise<number> {
  const {
    storage,
    paths,
    executionId,
    record,
    revisionByCallId,
    callIds,
    guard,
    isPending,
    failedCallIds,
    tryDeleteSubKey,
  } = opts;
  const pathKeys = callIds.map((callId) => `${pathPrefix(executionId)}${callId}`);
  const pathRaws = await storageGetMany<unknown>(storage, pathKeys);
  let deleted = 0;
  for (let i = 0; i < callIds.length; i += 1) {
    const callId = callIds[i];
    const key = pathKeys[i];
    const raw = pathRaws.get(key);
    if (raw === undefined) {
      continue;
    }
    if (isNoRecord(raw)) {
      if (await paths.deleteCleared(executionId, callId, isPending, guard)) {
        deleted += 1;
      } else if ((await isPending()) && (await storage.get<unknown>(key)) !== null) {
        failedCallIds.add(callId);
      }
      continue;
    }
    const stale = StalePathSchema.safeParse(raw).data;
    const tombstoneRevision = revisionByCallId.get(callId) ?? 0;
    const isStaleMatch =
      stale !== undefined &&
      !isEarlierRecord(record.nonce, stale.graphNonce) &&
      (stale.addedRevision === undefined || stale.addedRevision <= tombstoneRevision);
    if (isStaleMatch && (await tryDeleteSubKey(key, raw, callId))) {
      deleted += 1;
    }
  }
  return deleted;
}

async function deleteDedicatedClearedMarks(opts: {
  storage: StorageAdapter;
  executionId: string;
  record: CompactGraphMeta;
  callIds: ReadonlyArray<string>;
  tryDeleteSubKey: (key: string, prev: unknown, ownerCallId: string) => Promise<boolean>;
}): Promise<number> {
  const { storage, executionId, record, callIds, tryDeleteSubKey } = opts;
  const clearedKeys = callIds.map((callId) => `${clearedPrefix(executionId)}${callId}`);
  const clearedRaws = await storageGetMany<unknown>(storage, clearedKeys);
  let deleted = 0;
  for (let i = 0; i < clearedKeys.length; i += 1) {
    const key = clearedKeys[i];
    const callId = callIds[i];
    const raw = clearedRaws.get(key);
    if (raw === undefined) {
      continue;
    }
    const made = MadeNonceSchema.safeParse(raw).data;
    if (
      (!made || !isEarlierRecord(record.nonce, made.graphNonce)) &&
      (await tryDeleteSubKey(key, raw, callId))
    ) {
      deleted += 1;
    }
  }
  return deleted;
}

async function deleteClearedMarksForPaths(opts: {
  storage: StorageAdapter;
  paths: PathRecords;
  executionId: string;
  record: CompactGraphMeta;
  revisionByCallId: ReadonlyMap<string, number>;
  callIds: ReadonlyArray<string>;
  guard: StorageGuard;
  isPending: () => Promise<boolean>;
}): Promise<{
  readonly clearedMarks: number;
  readonly failedCallIds: ReadonlySet<string>;
}> {
  const { storage, paths, executionId, record, revisionByCallId, callIds, guard, isPending } = opts;
  const compactedSet = new Set(callIds);
  const failedCallIds = new Set<string>();

  const tryDeleteSubKey = async (
    key: string,
    prev: unknown,
    ownerCallId: string,
  ): Promise<boolean> => {
    if (
      await deleteConditional({
        storage,
        key,
        prev,
        guard,
      })
    ) {
      return true;
    }
    if ((await isPending()) && (await storage.get<unknown>(key)) !== null) {
      failedCallIds.add(ownerCallId);
    }
    return false;
  };

  let clearedMarks = await deleteDirectPathMarks({
    storage,
    paths,
    executionId,
    record,
    revisionByCallId,
    callIds,
    guard,
    isPending,
    failedCallIds,
    tryDeleteSubKey,
  });
  clearedMarks += await deleteDedicatedClearedMarks({
    storage,
    executionId,
    record,
    callIds,
    tryDeleteSubKey,
  });
  for (const prefix of [
    pathPrefix(executionId),
    clearedPrefix(executionId),
  ]) {
    clearedMarks += await deleteStrictlyBeneath({
      storage,
      prefix,
      callIds,
      tryDeleteSubKey,
    });
  }
  clearedMarks += await deleteTrailStubs({
    storage,
    executionId,
    callIds,
    compactedSet,
    tryDeleteSubKey,
  });
  for (const prefix of [
    `execution:${executionId}:pending:`,
    `execution:${executionId}:held:`,
    `execution:${executionId}:intent:`,
  ]) {
    clearedMarks += await deleteBeneathPrefix({
      storage,
      prefix,
      callIds,
      compactedSet,
      tryDeleteSubKey,
    });
  }

  return {
    clearedMarks,
    failedCallIds,
  };
}

async function deleteStrictlyBeneath({
  storage,
  prefix,
  callIds,
  tryDeleteSubKey,
}: {
  storage: StorageAdapter;
  prefix: string;
  callIds: ReadonlyArray<string>;
  tryDeleteSubKey: (key: string, prev: unknown, ownerCallId: string) => Promise<boolean>;
}): Promise<number> {
  const keys = await storage.list(prefix);
  if (keys.length === 0) {
    return 0;
  }
  const matched: Array<{
    readonly key: string;
    readonly ownerCallId: string;
  }> = [];
  for (const key of keys) {
    const suffix = key.slice(prefix.length);
    const ownerCallId = callIds.find((callId) => isBeneath(suffix, callId));
    if (ownerCallId !== undefined) {
      matched.push({
        key,
        ownerCallId,
      });
    }
  }
  if (matched.length === 0) {
    return 0;
  }
  const raws = await storageGetMany<unknown>(
    storage,
    matched.map(({ key }) => key),
  );
  let deleted = 0;
  for (const { key, ownerCallId } of matched) {
    const raw = raws.get(key);
    if (raw !== undefined && (await tryDeleteSubKey(key, raw, ownerCallId))) {
      deleted += 1;
    }
  }
  return deleted;
}

async function deleteTrailStubs({
  storage,
  executionId,
  callIds,
  compactedSet,
  tryDeleteSubKey,
}: {
  storage: StorageAdapter;
  executionId: string;
  callIds: ReadonlyArray<string>;
  compactedSet: ReadonlySet<string>;
  tryDeleteSubKey: (key: string, prev: unknown, ownerCallId: string) => Promise<boolean>;
}): Promise<number> {
  const trailKeys = await storage.list(stepTrailPrefix(executionId));
  if (trailKeys.length === 0) {
    return 0;
  }
  const trailRaws = await storageGetMany<unknown>(storage, trailKeys);
  let deleted = 0;
  for (const key of trailKeys) {
    const raw = trailRaws.get(key);
    const parsed = TrailPathSchema.safeParse(raw);
    if (!parsed.success) {
      continue;
    }
    const ownerCallId = ownerCallIdOf(parsed.data.path, callIds, compactedSet);
    if (ownerCallId !== undefined && (await tryDeleteSubKey(key, raw, ownerCallId))) {
      deleted += 1;
    }
  }
  return deleted;
}

async function deleteBeneathPrefix({
  storage,
  prefix,
  callIds,
  compactedSet,
  tryDeleteSubKey,
}: {
  storage: StorageAdapter;
  prefix: string;
  callIds: ReadonlyArray<string>;
  compactedSet: ReadonlySet<string>;
  tryDeleteSubKey: (key: string, prev: unknown, ownerCallId: string) => Promise<boolean>;
}): Promise<number> {
  const keys = await storage.list(prefix);
  if (keys.length === 0) {
    return 0;
  }
  const raws = await storageGetMany<unknown>(storage, keys);
  let deleted = 0;
  for (const key of keys) {
    const raw = raws.get(key);
    if (raw === undefined) {
      continue;
    }
    const suffix = key.slice(prefix.length);
    const parsed = RecordPlaceSchema.safeParse(raw).data;
    const candidates = [
      suffix,
      ...(isNoRecord(raw)
        ? [
            parsed?.ownerPlace,
          ]
        : []),
      parsed?.place,
      parsed?.position,
      parsed?.sent?.place,
      parsed?.madeBy?.place,
      parsed?.code,
    ];
    let ownerCallId: string | undefined;
    for (const candidate of candidates) {
      if (candidate !== undefined) {
        ownerCallId = ownerCallIdOf(candidate, callIds, compactedSet);
        if (ownerCallId !== undefined) {
          break;
        }
      }
    }
    if (ownerCallId !== undefined && (await tryDeleteSubKey(key, raw, ownerCallId))) {
      deleted += 1;
    }
  }
  return deleted;
}

async function reclaimGhostPaths(opts: {
  storage: StorageAdapter;
  paths: PathRecords;
  place: CompactPlace;
  record: CompactGraphMeta;
  handledCallIds: ReadonlySet<string>;
  effectiveThroughRevision: number;
  guard: StorageGuard;
}): Promise<number> {
  const { storage, paths, place, record, handledCallIds, effectiveThroughRevision, guard } = opts;
  let ghostMarks = 0;
  for (const path of await paths.list(place.executionId)) {
    const isGhost =
      path.graph === place.graph &&
      !handledCallIds.has(path.callId) &&
      !isEarlierRecord(record.nonce, path.graphNonce) &&
      path.addedRevision !== undefined &&
      path.addedRevision <= effectiveThroughRevision;
    if (!isGhost) {
      continue;
    }
    const key = `${pathPrefix(place.executionId)}${path.callId}`;
    const raw = await storage.get<unknown>(key);
    if (
      raw !== null &&
      raw !== undefined &&
      (await deleteConditional({
        storage,
        key,
        prev: raw,
        guard,
      }))
    ) {
      ghostMarks += 1;
    }
  }
  return ghostMarks;
}

async function deleteSelectedEntries(opts: {
  storage: StorageAdapter;
  selectedTombstones: ReadonlyArray<DroppedEntry>;
  selectedAdditions: ReadonlyArray<AdditionEntry>;
  failedCallIds: ReadonlySet<string>;
  effectiveThroughRevision: number;
  prevCompacted: number;
  guard: StorageGuard;
  isPending: () => Promise<boolean>;
}): Promise<{
  readonly tombstones: number;
  readonly additions: number;
  readonly throughRevision: number;
}> {
  const {
    storage,
    selectedTombstones,
    selectedAdditions,
    failedCallIds,
    effectiveThroughRevision,
    prevCompacted,
    guard,
    isPending,
  } = opts;
  let clampedThrough = effectiveThroughRevision;
  const clamp = (revision: number): void => {
    clampedThrough = Math.max(prevCompacted, Math.min(clampedThrough, revision - 1));
  };
  const clampPastFailure = async (key: string, revision: number): Promise<void> => {
    if ((await isPending()) && (await storage.get<unknown>(key)) !== null) {
      clamp(revision);
    }
  };

  let tombstones = 0;
  for (const entry of selectedTombstones) {
    if (failedCallIds.has(entry.callId)) {
      clamp(entry.revision);
      continue;
    }
    let anyDeleted = false;
    for (const { key, raw } of entry.items) {
      if (
        await deleteConditional({
          storage,
          key,
          prev: raw,
          guard,
        })
      ) {
        anyDeleted = true;
      } else {
        await clampPastFailure(key, entry.revision);
      }
    }
    if (anyDeleted) {
      tombstones += 1;
    }
  }

  let additions = 0;
  for (const entry of selectedAdditions) {
    if (
      await deleteConditional({
        storage,
        key: entry.key,
        prev: entry.raw,
        guard,
      })
    ) {
      additions += 1;
    } else {
      await clampPastFailure(entry.key, entry.revision);
    }
  }

  return {
    tombstones,
    additions,
    throughRevision: clampedThrough,
  };
}

/** Runs one crash-safe compaction sweep under `guard` (requiring `pending.id === pendingId`). */
export async function runCompactionSweep(opts: {
  storage: StorageAdapter;
  paths: PathRecords;
  place: CompactPlace;
  record: CompactGraphMeta;
  op: CompactOp;
  droppedPrefixes: ReadonlyArray<string>;
  additionPrefix: string;
  guard: StorageGuard;
  isPending: () => Promise<boolean>;
}): Promise<CompactionStats> {
  const { storage, paths, place, record, op, droppedPrefixes, additionPrefix, guard, isPending } =
    opts;
  const [tombstones, additions, rawPaths] = await Promise.all([
    listDroppedEntries({
      storage,
      place,
      record,
      prefixes: droppedPrefixes,
    }),
    listAdditionEntries(storage, additionPrefix, record),
    paths.list(place.executionId),
  ]);
  const livePaths = livePathsOfGraph({
    place,
    record,
    paths: rawPaths,
    tombstones,
  });
  const { selectedTombstones, selectedAdditions, effectiveThroughRevision } = selectBatch({
    tombstones,
    additions,
    liveRevisions: livePaths.revisions,
    canGuardWrites: Boolean(storage.swapGuarded) || !storage.swap,
    op,
    record,
  });
  const prevCompacted = record.compactedRevision ?? 0;
  if (!(await isPending())) {
    return {
      additions: 0,
      tombstones: 0,
      clearedMarks: 0,
      throughRevision: prevCompacted,
    };
  }

  // Delete cleared marks, residual intents/holds, & trails BEFORE tombstones so mid-sweep crashes leave zero orphans.
  const newlyCompactedTombstones = selectedTombstones.filter(
    (entry) =>
      !livePaths.callIds.has(entry.callId) &&
      !(prevCompacted > 0 && entry.revision <= prevCompacted),
  );
  const callIds = newlyCompactedTombstones.map(({ callId }) => callId);
  const revisionByCallId = new Map(
    newlyCompactedTombstones.map((entry) => [
      entry.callId,
      entry.revision,
    ]),
  );
  const { clearedMarks, failedCallIds } =
    callIds.length > 0
      ? await deleteClearedMarksForPaths({
          storage,
          paths,
          executionId: place.executionId,
          record,
          revisionByCallId,
          callIds,
          guard,
          isPending,
        })
      : {
          clearedMarks: 0,
          failedCallIds: new Set<string>(),
        };

  const ghostMarks = await reclaimGhostPaths({
    storage,
    paths,
    place,
    record,
    handledCallIds: new Set(callIds),
    effectiveThroughRevision,
    guard,
  });
  const deleted = await deleteSelectedEntries({
    storage,
    selectedTombstones,
    selectedAdditions,
    failedCallIds,
    effectiveThroughRevision,
    prevCompacted,
    guard,
    isPending,
  });

  return {
    additions: deleted.additions,
    tombstones: deleted.tombstones,
    clearedMarks: clearedMarks + ghostMarks,
    throughRevision: deleted.throughRevision,
  };
}

function minNumber(values: Iterable<number>): number | undefined {
  let min: number | undefined;
  for (const value of values) {
    min = min === undefined ? value : Math.min(min, value);
  }
  return min;
}

function isDynamicUncompactedDrop({
  entry,
  record,
  declaredSet,
  compacted,
}: {
  entry: DroppedEntry;
  record: CompactGraphMeta;
  declaredSet: ReadonlySet<string>;
  compacted: number;
}): boolean {
  return (
    !entry.isDeclared &&
    !declaredSet.has(entry.callId) &&
    !(record.declared === undefined && entry.revision === 0) &&
    !(compacted > 0 && entry.revision <= compacted)
  );
}

function maxSafeRetentionRevision(opts: {
  canGuardWrites: boolean;
  heard: number;
  compacted: number;
  liveRevisions: ReadonlySet<number>;
  rawDropped: ReadonlyArray<DroppedEntry>;
  record: CompactGraphMeta;
  declaredSet: ReadonlySet<string>;
  leftoverSet: ReadonlySet<string>;
}): number {
  const {
    canGuardWrites,
    heard,
    compacted,
    liveRevisions,
    rawDropped,
    record,
    declaredSet,
    leftoverSet,
  } = opts;
  if (canGuardWrites) {
    return heard;
  }
  const blocked: number[] = [];
  for (const rev of liveRevisions) {
    if (rev <= heard) {
      blocked.push(rev);
    }
  }
  for (const entry of rawDropped) {
    if (
      entry.revision <= heard &&
      leftoverSet.has(entry.callId) &&
      isDynamicUncompactedDrop({
        entry,
        record,
        declaredSet,
        compacted,
      })
    ) {
      blocked.push(entry.revision);
    }
  }
  const earliestBlocked = minNumber(blocked);
  return earliestBlocked !== undefined ? Math.max(compacted, earliestBlocked - 1) : heard;
}

async function planAgeCompaction(opts: {
  storage: StorageAdapter;
  additionPrefix: string;
  record: CompactGraphMeta;
  dropped: ReadonlyArray<DroppedEntry>;
  liveRevisions: ReadonlySet<number>;
  canGuardWrites: boolean;
  maxRev: number;
  compacted: number;
  minAgeMs: number;
  beforeMs: number;
  now: number;
}): Promise<{
  readonly ageBeforeMs?: number;
  readonly nextMinAgeAt?: number;
}> {
  const {
    storage,
    additionPrefix,
    record,
    dropped,
    liveRevisions,
    canGuardWrites,
    maxRev,
    compacted,
    minAgeMs,
    beforeMs,
    now,
  } = opts;
  const additions = (await listAdditionEntries(storage, additionPrefix, record)).filter(
    (entry) => entry.revision <= maxRev && !liveRevisions.has(entry.revision),
  );
  const allEntries: ReadonlyArray<{
    readonly revision: number;
    readonly at: number;
  }> = [
    ...dropped,
    ...additions,
  ];
  const unexpired = allEntries.filter((entry) => entry.at > beforeMs);
  const minUnexpiredRev = canGuardWrites
    ? undefined
    : minNumber(unexpired.map((entry) => entry.revision));
  const maxAgeSafeRev =
    minUnexpiredRev !== undefined ? Math.max(compacted, minUnexpiredRev - 1) : maxRev;
  if (allEntries.some((entry) => entry.revision <= maxAgeSafeRev && entry.at <= beforeMs)) {
    return {
      ageBeforeMs: beforeMs,
    };
  }
  const earliestUnexpiredAt = minNumber(unexpired.map((entry) => entry.at));
  return {
    nextMinAgeAt: (earliestUnexpiredAt ?? now) + minAgeMs,
  };
}

function planExcessCompaction(opts: {
  dropped: ReadonlyArray<DroppedEntry>;
  ageBeforeMs: number | undefined;
  maxTombstones: number;
  compacted: number;
  heard: number;
}): number | undefined {
  const { dropped, ageBeforeMs, maxTombstones, compacted, heard } = opts;
  const remaining =
    ageBeforeMs === undefined
      ? [
          ...dropped,
        ]
      : dropped.filter((entry) => entry.at > ageBeforeMs);
  if (remaining.length <= maxTombstones) {
    return undefined;
  }
  remaining.sort((a, b) => a.revision - b.revision || a.at - b.at);
  const target = remaining[remaining.length - maxTombstones - 1]?.revision ?? 0;
  if (target > compacted) {
    return target;
  }
  // Pre-upgrade dynamic tombstones have revision 0; compact up to revision 1 (capped at `heard`).
  return target === 0 && compacted === 0 ? Math.min(heard, 1) : undefined;
}

/**
 * Checks whether a declarative retention policy has eligible entries to compact right now,
 * avoiding empty CAS cycles when nothing has expired or exceeded `maxTombstones`.
 * Returns `nextMinAgeAt` when `minAgeMs` found nothing expired yet so the caller can skip
 * repeated scans on hot-path `add`s until that timestamp arrives.
 */
export async function planRetentionCompaction(opts: {
  storage: StorageAdapter;
  paths: PathRecords;
  place: CompactPlace;
  record: CompactGraphMeta;
  retention: OpenGraphRetention;
  droppedPrefixes: ReadonlyArray<string>;
  additionPrefix: string;
  now: number;
  checkMinAge?: boolean;
  checkMaxTombstones?: boolean;
}): Promise<{
  readonly ageBeforeMs?: number;
  readonly excessBeforeRevision?: number;
  readonly nextMinAgeAt?: number;
}> {
  const {
    storage,
    paths,
    place,
    record,
    retention,
    droppedPrefixes,
    additionPrefix,
    now,
    checkMinAge = true,
    checkMaxTombstones = true,
  } = opts;
  const heard = record.heard ?? 0;
  const compacted = record.compactedRevision ?? 0;
  const beforeMs =
    checkMinAge && retention.minAgeMs !== undefined ? now - retention.minAgeMs : undefined;
  const wantMaxTombstones =
    checkMaxTombstones &&
    retention.maxTombstones !== undefined &&
    (record.lastDropRevision ?? heard) > compacted;
  if (heard <= compacted || (beforeMs === undefined && !wantMaxTombstones)) {
    return {};
  }

  const canGuardWrites = Boolean(storage.swapGuarded) || !storage.swap;
  const [rawDropped, rawPaths] = await Promise.all([
    listDroppedEntries({
      storage,
      place,
      record,
      prefixes: droppedPrefixes,
    }),
    beforeMs !== undefined || !canGuardWrites ? paths.list(place.executionId) : Promise.resolve([]),
  ]);
  const liveRevisions =
    rawPaths.length > 0
      ? livePathsOfGraph({
          place,
          record,
          paths: rawPaths,
          tombstones: rawDropped,
        }).revisions
      : new Set<number>();
  const leftoverSet = new Set(record.leftovers ?? []);
  const declaredSet = new Set(record.declared ?? []);
  const maxRev = Math.min(
    heard,
    maxSafeRetentionRevision({
      canGuardWrites,
      heard,
      compacted,
      liveRevisions,
      rawDropped,
      record,
      declaredSet,
      leftoverSet,
    }),
  );
  const dropped = rawDropped.filter(
    (entry) =>
      isDynamicUncompactedDrop({
        entry,
        record,
        declaredSet,
        compacted,
      }) &&
      !leftoverSet.has(entry.callId) &&
      entry.revision <= maxRev,
  );

  const ageResult =
    beforeMs !== undefined && retention.minAgeMs !== undefined
      ? await planAgeCompaction({
          storage,
          additionPrefix,
          record,
          dropped,
          liveRevisions,
          canGuardWrites,
          maxRev,
          compacted,
          minAgeMs: retention.minAgeMs,
          beforeMs,
          now,
        })
      : {};
  const excessBeforeRevision =
    wantMaxTombstones && retention.maxTombstones !== undefined
      ? planExcessCompaction({
          dropped,
          ageBeforeMs: ageResult.ageBeforeMs,
          maxTombstones: retention.maxTombstones,
          compacted,
          heard,
        })
      : undefined;

  return buildRetentionPlan(ageResult, excessBeforeRevision);
}

function buildRetentionPlan(
  ageResult: {
    readonly ageBeforeMs?: number;
    readonly nextMinAgeAt?: number;
  },
  excessBeforeRevision: number | undefined,
): {
  readonly ageBeforeMs?: number;
  readonly excessBeforeRevision?: number;
  readonly nextMinAgeAt?: number;
} {
  return {
    ...(ageResult.ageBeforeMs !== undefined && {
      ageBeforeMs: ageResult.ageBeforeMs,
    }),
    ...(excessBeforeRevision !== undefined && {
      excessBeforeRevision,
    }),
    ...(ageResult.nextMinAgeAt !== undefined && {
      nextMinAgeAt: ageResult.nextMinAgeAt,
    }),
  };
}

//#endregion
