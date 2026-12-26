/**
 * Cassette replay policy over Noetic's durable step ledger (spec 39).
 *
 * Keeps provider-boundary entries across completed turns without pruning or
 * retention caps, matches by canonical request projection (indexed by sync
 * `hashText`), isolates runtime state on a fresh in-memory adapter, and
 * commits updated turns atomically on turn success.
 */

import type {
  ArtifactStore,
  Item,
  NoeticError,
  StepMeta,
  StorageAdapter,
} from '@noetic-tools/types';
import { frameworkCast, NoeticConfigError, NoeticErrorImpl } from '@noetic-tools/types';
import { z } from 'zod';
import { hashText } from '../../util/hash-text';
import { isBeneath } from './parking';

//#region Public Types

/** @public Cassette replay configuration for dev debugging and deterministic testing (spec 39). */
export interface CassetteConfig {
  /**
   * When `true`, never invoke live models or external boundaries and never write to
   * cassette storage: any miss, request diff, unconsumed entry/turn, or blocked live
   * call throws `NoeticError` (`kind: 'replay_diverged'`). Default `false` (replay
   * matching prefix, run live on divergence, and commit the updated cassette on turn
   * success).
   */
  strict?: boolean;
}

/** @internal Reason codes for `NoeticError` (`kind: 'replay_diverged'`). */
export type ReplayDivergedReason = Extract<
  NoeticError,
  {
    kind: 'replay_diverged';
  }
>['reason'];

/** @internal A layer state write captured during a tool call or failed retry attempt. */
export interface CassetteLayerWrite {
  executionId: string;
  layerId: string;
  state: unknown;
}

/** @internal One provider-boundary entry stored inside a cassette turn document. */
export interface CassetteEntry {
  path: string;
  stepId: string;
  kind: string;
  request: unknown;
  requestHash: string;
  output: unknown;
  effect?: boolean;
  connections?: string[];
  acpSessions?: string[];
  layerWrites?: CassetteLayerWrite[];
  lastStepMeta?: StepMeta | null;
  cwd?: {
    cwd: string;
    previousCwd?: string;
  };
  appendedItems?: unknown[];
  usage?: unknown;
  cost?: number;
}

/** @internal Per-turn cassette document stored under `cassette:<encThreadId>:turn:<encTurnKey>`. */
export interface CassetteTurnDocument {
  schemaVersion: 1;
  clockMs: number;
  tzOffsetMinutes: number;
  messageCount: number;
  entries: Record<string, CassetteEntry>;
}

/** @internal Thread-level cassette metadata stored under `cassette:<encThreadId>:meta`. */
export interface CassetteMetaDocument {
  schemaVersion: 1;
  turnKeys: string[];
}

/** @internal Thread-level per-text embed cache stored under `cassette:<encThreadId>:embeds`. */
export interface CassetteEmbedsDocument {
  schemaVersion: 1;
  entries: Record<string, number[]>;
}

/** @internal Binary artifact payload stored under `cassette:<encThreadId>:blob:<sha256>`. */
export interface CassetteBlobDocument {
  mimeType: string;
  base64: string;
}

/** @internal Per-call collector inherited across suppressed nested runs inside `tool.execute`. */
export interface CassetteToolCollector {
  readonly connections: Set<string>;
  readonly acpSessions: Set<string>;
  readonly layerWrites: CassetteLayerWrite[];
  readonly allowedStateIds: ReadonlySet<string>;
  readonly childContextIds: Set<string>;
  nonReplayable: boolean;
  settled: boolean;
}

/** @internal Deterministic ID factory active during a cassette turn. */
export type CassetteIdFactory = (scope: string, path?: string, ordinal?: number) => string;

//#endregion

//#region Schemas

const CassetteLayerWriteSchema = z.object({
  executionId: z.string(),
  layerId: z.string(),
  state: z.unknown().default(undefined),
});

/** @internal Zod schema validating a single `CassetteEntry`. */
export const CassetteEntrySchema = z.object({
  path: z.string().min(1),
  stepId: z.string(),
  kind: z.string(),
  request: z.unknown().default(undefined),
  requestHash: z.string(),
  output: z.unknown().default(undefined),
  effect: z.boolean().optional(),
  connections: z.array(z.string()).optional(),
  acpSessions: z.array(z.string()).optional(),
  layerWrites: z.array(CassetteLayerWriteSchema).optional(),
  lastStepMeta: z.unknown().optional(),
  cwd: z
    .object({
      cwd: z.string(),
      previousCwd: z.string().optional(),
    })
    .optional(),
  appendedItems: z.array(z.unknown()).optional(),
  usage: z.unknown().optional(),
  cost: z.number().optional(),
});

/** @internal Zod schema validating a `CassetteTurnDocument`. */
export const CassetteTurnDocumentSchema = z.object({
  schemaVersion: z.literal(1),
  clockMs: z.number(),
  tzOffsetMinutes: z.number(),
  messageCount: z.number().int().positive(),
  entries: z.record(z.string(), CassetteEntrySchema),
});

/** @internal Zod schema validating a `CassetteMetaDocument`. */
export const CassetteMetaDocumentSchema = z.object({
  schemaVersion: z.literal(1),
  turnKeys: z.array(z.string()),
});

/** @internal Zod schema validating a `CassetteEmbedsDocument`. */
export const CassetteEmbedsDocumentSchema = z.object({
  schemaVersion: z.literal(1),
  entries: z.record(z.string(), z.array(z.number())),
});

//#endregion

//#region Storage Keys

/** @internal Prefix owning every cassette key for `threadId`. */
export function cassettePrefix(threadId: string): string {
  return `cassette:${encodeURIComponent(threadId)}:`;
}

/** @internal Key for `threadId`'s cassette metadata document. */
export function cassetteMetaKey(threadId: string): string {
  return `${cassettePrefix(threadId)}meta`;
}

/** @internal Key for one turn document of `threadId`. */
export function cassetteTurnKey(threadId: string, turnKey: string): string {
  return `${cassettePrefix(threadId)}turn:${encodeURIComponent(turnKey)}`;
}

/** @internal Key for `threadId`'s per-text embed cache. */
export function cassetteEmbedsKey(threadId: string): string {
  return `${cassettePrefix(threadId)}embeds`;
}

/** @internal Key for one binary blob stored for `threadId`. */
export function cassetteBlobKey(threadId: string, sha256: string): string {
  return `${cassettePrefix(threadId)}blob:${sha256}`;
}

//#endregion

//#region Canonicalization & Structural Comparison

/**
 * Recursively sort object keys so `JSON.stringify` produces canonical,
 * deterministic output. Never strips arbitrary user keys.
 */
export function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((el) => canonicalizeValue(el));
  }
  const obj = frameworkCast<Record<string, unknown>>(value);
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const v = obj[key];
    if (v !== undefined) {
      sorted[key] = canonicalizeValue(v);
    }
  }
  return sorted;
}

/**
 * Targeted `Item` envelope normalization (spec 39):
 * - Strips only the volatile envelope field `id` on known `Item` objects.
 * - Rewrites `callId` / `call_id` on `function_call` and `function_call_output`
 *   envelopes to per-request ordinals (`call_0`, `call_1`, ...) so call/result
 *   pairing stays encoded in the hash.
 * - Never strips keys inside `args`, `arguments`, schemas, or message content.
 */
export function canonicalizeItems(items: readonly unknown[]): unknown[] {
  const callIds = new Map<string, string>();
  const mapCallId = (raw: string): string => {
    let mapped = callIds.get(raw);
    if (!mapped) {
      mapped = `call_${callIds.size}`;
      callIds.set(raw, mapped);
    }
    return mapped;
  };

  return items.map((item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      return canonicalizeValue(item);
    }
    const rec = frameworkCast<Record<string, unknown>>(item);
    const copy: Record<string, unknown> = {};
    const type = typeof rec.type === 'string' ? rec.type : undefined;
    const isCallEnvelope = type === 'function_call' || type === 'function_call_output';

    for (const key of Object.keys(rec).sort()) {
      if (key === 'id') {
        continue;
      }
      const val = rec[key];
      if (val === undefined) {
        continue;
      }
      if (isCallEnvelope && (key === 'callId' || key === 'call_id') && typeof val === 'string') {
        copy[key] = mapCallId(val);
        continue;
      }
      copy[key] = canonicalizeValue(val);
    }
    return copy;
  });
}

/** Synchronous `cyrb53` hash of a canonicalized request projection. */
export function fingerprintRequest(canonical: unknown): string {
  const json = JSON.stringify(canonical) ?? 'undefined';
  return hashText(json);
}

/**
 * Compares two objects when either is of the kind it covers, or returns undefined
 * when neither is. Two objects of different kinds are never equal.
 */
type KindEquality = (a: object, b: object) => boolean | undefined;

function equalDates(a: object, b: object): boolean | undefined {
  if (!(a instanceof Date && b instanceof Date)) {
    return a instanceof Date || b instanceof Date ? false : undefined;
  }
  return Object.is(a.getTime(), b.getTime());
}

function equalMaps(a: object, b: object): boolean | undefined {
  if (!(a instanceof Map && b instanceof Map)) {
    return a instanceof Map || b instanceof Map ? false : undefined;
  }
  if (a.size !== b.size) {
    return false;
  }
  for (const [k, v] of a) {
    if (!b.has(k) || !deepEqualStructural(v, b.get(k))) {
      return false;
    }
  }
  return true;
}

function equalSets(a: object, b: object): boolean | undefined {
  if (!(a instanceof Set && b instanceof Set)) {
    return a instanceof Set || b instanceof Set ? false : undefined;
  }
  if (a.size !== b.size) {
    return false;
  }
  for (const v of a) {
    if (!b.has(v)) {
      return false;
    }
  }
  return true;
}

function equalBytes(a: object, b: object): boolean | undefined {
  if (!(ArrayBuffer.isView(a) && ArrayBuffer.isView(b))) {
    return ArrayBuffer.isView(a) || ArrayBuffer.isView(b) ? false : undefined;
  }
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  const va = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  const vb = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  for (let i = 0; i < va.length; i++) {
    if (va[i] !== vb[i]) {
      return false;
    }
  }
  return true;
}

function equalArrays(a: object, b: object): boolean | undefined {
  if (!(Array.isArray(a) && Array.isArray(b))) {
    return Array.isArray(a) || Array.isArray(b) ? false : undefined;
  }
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (!deepEqualStructural(a[i], b[i])) {
      return false;
    }
  }
  return true;
}

/** What a key without a value is on record as: it is not there. */
const keysOf = (record: Record<string, unknown>): string[] =>
  Object.keys(record).filter((key) => record[key] !== undefined);

function equalRecords(a: object, b: object): boolean {
  const ra = frameworkCast<Record<string, unknown>>(a);
  const rb = frameworkCast<Record<string, unknown>>(b);
  const keysA = keysOf(ra);
  const keysB = keysOf(rb);
  if (keysA.length !== keysB.length) {
    return false;
  }
  for (const key of keysA) {
    if (!Object.hasOwn(rb, key)) {
      return false;
    }
    if (!deepEqualStructural(ra[key], rb[key])) {
      return false;
    }
  }
  return true;
}

const KindEqualities: ReadonlyArray<KindEquality> = [
  equalDates,
  equalMaps,
  equalSets,
  equalBytes,
  equalArrays,
];

/** Structural deep equality covering `Map`, `Set`, `Date`, typed arrays, arrays, and plain objects. */
export function deepEqualStructural(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  for (const equalKind of KindEqualities) {
    const equal = equalKind(a, b);
    if (equal !== undefined) {
      return equal;
    }
  }
  return equalRecords(a, b);
}

//#endregion

//#region Portable Base64 & Native BlobRef Persistence

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(base64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

interface NativeBlobPayload {
  uri: string;
  mimeType: string;
  bytes: number;
  sha256: string;
}

function asNativeBlobRef(value: unknown): NativeBlobPayload | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const inner = frameworkCast<Record<string, unknown>>(value).$blob;
  if (inner === null || typeof inner !== 'object' || Array.isArray(inner)) {
    return undefined;
  }
  const b = frameworkCast<Record<string, unknown>>(inner);
  if (
    typeof b.uri === 'string' &&
    typeof b.mimeType === 'string' &&
    typeof b.bytes === 'number' &&
    typeof b.sha256 === 'string'
  ) {
    return {
      uri: b.uri,
      mimeType: b.mimeType,
      bytes: b.bytes,
      sha256: b.sha256,
    };
  }
  return undefined;
}

function collectBlobRefs(value: unknown, out: NativeBlobPayload[]): void {
  const ref = asNativeBlobRef(value);
  if (ref) {
    out.push(ref);
    return;
  }
  if (value === null || typeof value !== 'object') {
    return;
  }
  if (Array.isArray(value)) {
    for (const el of value) {
      collectBlobRefs(el, out);
    }
    return;
  }
  for (const v of Object.values(frameworkCast<Record<string, unknown>>(value))) {
    collectBlobRefs(v, out);
  }
}

async function readStreamBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Persist all native `BlobRef`s referenced by `value` into `storage`.
 * Returns `{ sensitive: true }` if any referenced blob is marked `sensitive`
 * in `artifacts` (such entries are non-replayable and never persisted).
 */
export async function persistBlobsInValue(params: {
  turn: CassetteTurnSession;
  artifacts: ArtifactStore | undefined;
  value: unknown;
}): Promise<{
  sensitive: boolean;
}> {
  const { turn, artifacts, value } = params;
  if (!artifacts) {
    return {
      sensitive: false,
    };
  }
  const refs: NativeBlobPayload[] = [];
  collectBlobRefs(value, refs);
  // First pass: check all blobs for sensitivity before staging anything.
  for (const ref of refs) {
    const meta = await artifacts.head(ref.uri);
    if (meta?.sensitive) {
      return {
        sensitive: true,
      };
    }
  }
  if (turn.strict) {
    return {
      sensitive: false,
    };
  }
  for (const ref of refs) {
    const stream = await artifacts.get(ref.uri);
    if (!stream) {
      continue;
    }
    const bytes = await readStreamBytes(stream);
    const doc: CassetteBlobDocument = {
      mimeType: ref.mimeType,
      base64: bytesToBase64(bytes),
    };
    turn.pendingBlobs.set(cassetteBlobKey(turn.threadId, ref.sha256), doc);
    turn.dirty = true;
  }
  return {
    sensitive: false,
  };
}

/** Restore any native `BlobRef`s referenced by `value` back into `artifacts`. */
export async function restoreBlobsInValue(params: {
  storage: StorageAdapter;
  artifacts: ArtifactStore | undefined;
  threadId: string;
  value: unknown;
}): Promise<void> {
  const { storage, artifacts, threadId, value } = params;
  if (!artifacts) {
    return;
  }
  const refs: NativeBlobPayload[] = [];
  collectBlobRefs(value, refs);
  for (const ref of refs) {
    const existing = await artifacts.head(ref.uri);
    if (existing) {
      continue;
    }
    const doc = await storage.get<CassetteBlobDocument>(cassetteBlobKey(threadId, ref.sha256));
    if (!doc) {
      continue;
    }
    await artifacts.put(base64ToBytes(doc.base64), {
      mimeType: doc.mimeType,
    });
  }
}

//#endregion

//#region Deterministic ID Factory

/** @internal Builds a deterministic ID generator scoped to `(threadId, turnKey)`. */
export function createCassetteIdFactory(threadId: string, turnKey: string): CassetteIdFactory {
  const counters = new Map<string, number>();
  const threadTag = encodeURIComponent(threadId);
  return (scope: string, path = '', ordinal?: number): string => {
    const key = `${scope}:${path}`;
    const n = ordinal ?? counters.get(key) ?? 0;
    if (ordinal === undefined) {
      counters.set(key, n + 1);
    }
    return path.length > 0
      ? `${scope}:${threadTag}:${turnKey}:${path}:${n}`
      : `${scope}:${threadTag}:${turnKey}:${n}`;
  };
}

//#endregion

//#region Turn Session & Manager

/** @internal Result of looking up a provider boundary in the active cassette turn. */
export type CassetteLookupResult =
  | {
      hit: true;
      entry: CassetteEntry;
    }
  | {
      hit: false;
      reason: 'missing' | 'step_changed' | 'request_changed' | 'tainted' | 'live_call_blocked';
      expected?: unknown;
    };

/** @internal Creates a structured `replay_diverged` `NoeticErrorImpl`. */
export function replayDivergedError(params: {
  threadId: string;
  path?: string;
  stepId?: string;
  reason: ReplayDivergedReason;
  diff?: {
    expected: unknown;
    actual: unknown;
  };
}): NoeticErrorImpl {
  return new NoeticErrorImpl({
    kind: 'replay_diverged',
    threadId: params.threadId,
    ...(params.path !== undefined && {
      path: params.path,
    }),
    ...(params.stepId !== undefined && {
      stepId: params.stepId,
    }),
    reason: params.reason,
    ...(params.diff !== undefined && {
      diff: params.diff,
    }),
  });
}

function sortEntriesRecord(map: Map<string, CassetteEntry>): Record<string, CassetteEntry> {
  const out: Record<string, CassetteEntry> = {};
  for (const key of [
    ...map.keys(),
  ].sort()) {
    const entry = map.get(key);
    if (entry !== undefined) {
      out[key] = entry;
    }
  }
  return out;
}

/**
 * @internal
 * In-memory draft and replay cursor for one active turn of a cassette thread.
 * Never writes to `storage` until `commit()` succeeds on a clean turn end.
 */
export class CassetteTurnSession {
  readonly draft = new Map<string, CassetteEntry>();
  readonly readPaths = new Set<string>();
  readonly droppedPaths = new Set<string>();
  readonly replayedEffects = new Map<string, string>();
  readonly replayedConnections = new Set<string>();
  readonly replayedAcpSessions = new Set<string>();
  readonly refusedPrefixes = new Set<string>();
  readonly activeParallels = new Map<string, (segment: string, on: string) => boolean>();
  readonly pendingBlobs = new Map<string, CassetteBlobDocument>();
  readonly pendingEmbeds = new Map<string, number[]>();
  readonly idFactory: CassetteIdFactory;

  clockMs: number;
  tzOffsetMinutes: number;
  messageCount: number;
  dirty = false;
  diverged = false;
  abandoned = false;
  latchedStrictError: NoeticErrorImpl | undefined;

  constructor(
    readonly manager: CassetteManager,
    readonly threadId: string,
    readonly turnKey: string,
    readonly turnIndex: number,
    readonly recorded: CassetteTurnDocument | null,
    messageCount: number,
  ) {
    this.idFactory = createCassetteIdFactory(threadId, turnKey);
    if (recorded) {
      this.clockMs = recorded.clockMs;
      this.tzOffsetMinutes = recorded.tzOffsetMinutes;
      this.messageCount = recorded.messageCount;
      for (const [k, v] of Object.entries(recorded.entries)) {
        this.draft.set(k, v);
      }
    } else {
      this.clockMs = Date.now();
      this.tzOffsetMinutes = new Date().getTimezoneOffset();
      this.messageCount = messageCount;
      this.dirty = true;
      this.diverged = true;
    }
  }

  get strict(): boolean {
    return this.manager.strict;
  }

  /** Content clock for this turn (frozen within the turn). */
  contentNow = (): number => this.clockMs;

  /** Latch the first strict divergence on this turn so it cannot be swallowed. */
  latchStrict(err: NoeticErrorImpl): NoeticErrorImpl {
    if (!this.latchedStrictError) {
      this.latchedStrictError = err;
    }
    return err;
  }

  /** Record a confirmed cassette hit into `readPaths` and prefix-guard sets. */
  acceptHit(entry: CassetteEntry): void {
    this.readPaths.add(entry.path);
    if (entry.effect) {
      this.replayedEffects.set(entry.path, entry.path);
    }
    if (entry.connections) {
      for (const name of entry.connections) {
        this.replayedConnections.add(name);
      }
    }
    if (entry.acpSessions) {
      for (const id of entry.acpSessions) {
        this.replayedAcpSessions.add(id);
      }
    }
  }

  /** Counts the holds beneath `path` as read: what they came to is in the result that is replayed. */
  acceptHoldsOf(path: string): void {
    for (const entry of Object.values(this.recorded?.entries ?? {})) {
      if (entry.kind === 'hold' && isBeneath(entry.path, path)) {
        this.acceptHit(entry);
      }
    }
  }

  /** Look up a boundary entry by path and canonical request. */
  lookup(params: {
    path: string;
    stepId: string;
    kind: string;
    request: unknown;
    tainted: boolean;
    /** When `true`, caller must invoke `acceptHit(entry)` once post-lookup validation succeeds. */
    deferHit?: boolean;
  }): CassetteLookupResult {
    if (this.droppedPaths.has(params.path)) {
      return {
        hit: false,
        reason: 'live_call_blocked',
      };
    }
    if (params.tainted) {
      return {
        hit: false,
        reason: 'tainted',
      };
    }
    const existing = this.recorded?.entries[params.path];
    if (!existing) {
      return {
        hit: false,
        reason: 'missing',
      };
    }
    if (existing.stepId !== params.stepId || existing.kind !== params.kind) {
      return {
        hit: false,
        reason: 'step_changed',
        expected: {
          stepId: existing.stepId,
          kind: existing.kind,
        },
      };
    }
    const canonical = canonicalizeValue(params.request);
    const hash = fingerprintRequest(canonical);
    if (existing.requestHash !== hash || !deepEqualStructural(existing.request, canonical)) {
      return {
        hit: false,
        reason: 'request_changed',
        expected: existing.request,
      };
    }
    if (!params.deferHit) {
      this.acceptHit(existing);
    }
    const cloned = safeCloneState(existing);
    return {
      hit: true,
      entry: cloned.ok ? frameworkCast<CassetteEntry>(cloned.value) : existing,
    };
  }

  /** Record a boundary entry into the in-memory draft (no-op in strict mode or under refused prefixes). */
  record(entry: CassetteEntry): void {
    if (this.strict) {
      return;
    }
    for (const prefix of this.refusedPrefixes) {
      if (entry.path === prefix || isBeneath(entry.path, prefix)) {
        return;
      }
    }
    this.draft.set(entry.path, entry);
    this.readPaths.add(entry.path);
    this.dirty = true;
  }

  /** Discard `prefix` and every entry beneath it from the draft (except those matching `exclude`). Returns dropped entries. */
  dropSubtree(
    prefix: string,
    refuseFutureWrites = false,
    exclude?: (key: string) => boolean,
  ): CassetteEntry[] {
    if (refuseFutureWrites) {
      this.refusedPrefixes.add(prefix);
    }
    if (this.recorded) {
      for (const key of Object.keys(this.recorded.entries)) {
        if (exclude?.(key)) {
          continue;
        }
        if (key === prefix || isBeneath(key, prefix)) {
          this.droppedPaths.add(key);
        }
      }
    }
    const dropped: CassetteEntry[] = [];
    for (const [key, entry] of this.draft) {
      if (exclude?.(key)) {
        continue;
      }
      if (key === prefix || isBeneath(key, prefix)) {
        dropped.push(entry);
        this.draft.delete(key);
        this.dirty = true;
      }
    }
    return dropped;
  }

  /**
   * Register an active `inParallel` prefix so sibling legs don't block each other on
   * `replayedEffects`. A leg that `waitsFor` another runs after it, so that one still blocks it.
   */
  registerActiveParallel(
    parPath: string,
    waitsFor: (segment: string, on: string) => boolean = () => false,
  ): void {
    this.activeParallels.set(parPath, waitsFor);
  }

  /** Unregister a finished `inParallel` prefix so its replayed effects guard subsequent steps. */
  unregisterActiveParallel(parPath: string): void {
    this.activeParallels.delete(parPath);
  }

  /** Check effect prefix guard before transitioning a context to live execution. */
  checkEffectPrefixGuard(path: string, stepId: string, ignoreEffectPath?: string): void {
    let blockingEffect: string | undefined;
    for (const [key, effPath] of this.replayedEffects.entries()) {
      if (
        ignoreEffectPath !== undefined &&
        effPath === ignoreEffectPath &&
        !key.startsWith('prior:')
      ) {
        continue;
      }
      let onDifferentParallelSibling = false;
      if (!key.startsWith('prior:')) {
        for (const [parPrefix, waitsFor] of this.activeParallels) {
          const bracketPrefix = `${parPrefix}[`;
          if (effPath.startsWith(bracketPrefix) && path.startsWith(bracketPrefix)) {
            const effEnd = effPath.indexOf(']', bracketPrefix.length);
            const pathEnd = path.indexOf(']', bracketPrefix.length);
            if (effEnd !== -1 && pathEnd !== -1) {
              const effSegment = effPath.slice(bracketPrefix.length - 1, effEnd + 1);
              const pathSegment = path.slice(bracketPrefix.length - 1, pathEnd + 1);
              if (effSegment !== pathSegment && !waitsFor(pathSegment, effSegment)) {
                onDifferentParallelSibling = true;
                break;
              }
            }
          }
        }
      }
      if (!onDifferentParallelSibling) {
        blockingEffect = effPath;
        break;
      }
    }
    if (blockingEffect !== undefined) {
      throw this.latchStrict(
        replayDivergedError({
          threadId: this.threadId,
          path,
          stepId,
          reason: 'effect_prefix_required',
          diff: {
            expected: {
              replayedEffectPath: blockingEffect,
            },
            actual: {
              livePath: path,
            },
          },
        }),
      );
    }
  }

  /** Check stateful connection / ACP prefix guard before a live call on that resource. */
  checkStatefulPrefixGuard(params: {
    path: string;
    stepId: string;
    connection?: string;
    acpSession?: string;
  }): void {
    if (params.connection && this.replayedConnections.has(params.connection)) {
      throw this.latchStrict(
        replayDivergedError({
          threadId: this.threadId,
          path: params.path,
          stepId: params.stepId,
          reason: 'stateful_prefix_required',
          diff: {
            expected: {
              replayedConnection: params.connection,
            },
            actual: {
              livePath: params.path,
            },
          },
        }),
      );
    }
    if (params.acpSession && this.replayedAcpSessions.has(params.acpSession)) {
      throw this.latchStrict(
        replayDivergedError({
          threadId: this.threadId,
          path: params.path,
          stepId: params.stepId,
          reason: 'stateful_prefix_required',
          diff: {
            expected: {
              replayedAcpSession: params.acpSession,
            },
            actual: {
              livePath: params.path,
            },
          },
        }),
      );
    }
  }

  /**
   * Finalize the turn on success:
   * - In `strict: true`: rethrow any latched error, verify zero unconsumed entries, never write.
   * - In `strict: false`: drop unconsumed entries on divergence, commit if dirty, and truncate trailing turns on divergence.
   */
  async commit(): Promise<void> {
    if (this.abandoned) {
      return;
    }
    if (this.latchedStrictError) {
      throw this.latchedStrictError;
    }
    if (this.strict) {
      this.requireFullyRead();
      return;
    }

    this.dropUnread();

    if (!this.dirty && this.pendingBlobs.size === 0 && this.pendingEmbeds.size === 0) {
      return;
    }

    // Validate meta schema before writing any blobs, embeds, or turn document.
    await this.manager.validateMeta(this.threadId);

    for (const [blobKey, blobDoc] of this.pendingBlobs) {
      await this.manager.storage.set(blobKey, blobDoc);
    }
    this.pendingBlobs.clear();

    if (this.pendingEmbeds.size > 0) {
      await this.manager.flushEmbeds(this.threadId, this.pendingEmbeds);
      this.pendingEmbeds.clear();
    }

    if (!this.dirty) {
      return;
    }

    const doc: CassetteTurnDocument = {
      schemaVersion: 1,
      clockMs: this.clockMs,
      tzOffsetMinutes: this.tzOffsetMinutes,
      messageCount: this.messageCount,
      entries: sortEntriesRecord(this.draft),
    };
    await this.manager.commitTurn({
      threadId: this.threadId,
      turnKey: this.turnKey,
      turnIndex: this.turnIndex,
      doc,
      diverged: this.diverged,
    });
  }

  /** Paths of the recorded entries this turn never read. */
  private unreadPaths(): string[] {
    return Object.keys(this.recorded?.entries ?? {}).filter((path) => !this.readPaths.has(path));
  }

  private requireFullyRead(): void {
    const unread = this.unreadPaths();
    if (unread.length === 0) {
      return;
    }
    throw this.latchStrict(
      replayDivergedError({
        threadId: this.threadId,
        reason: 'unconsumed_entries',
        diff: {
          expected: unread.sort(),
          actual: [],
        },
      }),
    );
  }

  /** A recorded entry can go unread without a miss (e.g. its step was deleted). */
  private dropUnread(): void {
    for (const path of this.unreadPaths()) {
      this.draft.delete(path);
      this.dirty = true;
      this.diverged = true;
    }
  }
}

/**
 * @internal
 * Harness-scoped coordinator for cassette replay (spec 39).
 */
export class CassetteManager {
  readonly strict: boolean;
  private readonly turnCursors = new Map<string, number>();
  private readonly readTurnKeys = new Map<string, Set<string>>();
  private readonly incompleteThreads = new Set<string>();
  private readonly unobservedStrictErrors = new Map<string, NoeticErrorImpl>();
  private readonly openingThreads = new Set<string>();
  private readonly activeRootThreads = new Map<string, string>(); // threadId -> root ctx.id
  private readonly activeTurnSessions = new Map<string, CassetteTurnSession>(); // threadId -> active turn
  private readonly threadEffects = new Map<string, Set<string>>();
  private readonly threadConnections = new Map<string, Set<string>>();
  private readonly threadAcpSessions = new Map<string, Set<string>>();

  constructor(
    readonly storage: StorageAdapter,
    config: CassetteConfig,
  ) {
    this.strict = config.strict ?? false;
  }

  /** Peek the next recorded turn's `messageCount` without advancing the cursor. */
  async peekRecordedMessageCount(
    threadId: string,
    firstMessageId?: string,
  ): Promise<number | null> {
    const cursor = this.turnCursors.get(threadId) ?? 0;
    const turnKey = firstMessageId ? `msg:${encodeURIComponent(firstMessageId)}` : `turn:${cursor}`;
    const raw = await this.storage.get<unknown>(cassetteTurnKey(threadId, turnKey));
    if (!raw) {
      return null;
    }
    const parsed = CassetteTurnDocumentSchema.safeParse(raw);
    return parsed.success ? parsed.data.messageCount : null;
  }

  /** Open a new cassette turn session for `threadId` and advance its turn cursor. */
  async openTurn(params: {
    threadId: string;
    firstMessageId?: string;
    messageCount: number;
    rootContextId?: string;
  }): Promise<CassetteTurnSession> {
    if (
      this.openingThreads.has(params.threadId) ||
      this.activeTurnSessions.has(params.threadId) ||
      this.activeRootThreads.has(params.threadId)
    ) {
      throw new NoeticConfigError({
        code: 'CASSETTE_CONCURRENT_ROOT',
        message: `Thread '${params.threadId}' already has an active root run in cassette mode.`,
        hint: 'Await the first run or execute() turn on this threadId before starting another on the same threadId.',
      });
    }
    this.openingThreads.add(params.threadId);
    if (params.rootContextId) {
      this.activeRootThreads.set(params.threadId, params.rootContextId);
    }
    const cursor = this.turnCursors.get(params.threadId) ?? 0;
    const turnKey = params.firstMessageId
      ? `msg:${encodeURIComponent(params.firstMessageId)}`
      : `turn:${cursor}`;
    this.turnCursors.set(params.threadId, cursor + 1);

    let recorded: CassetteTurnDocument | null = null;
    try {
      await this.validateMeta(params.threadId);
      const raw = await this.storage.get<unknown>(cassetteTurnKey(params.threadId, turnKey));
      if (raw !== null) {
        const parsed = CassetteTurnDocumentSchema.safeParse(raw);
        if (!parsed.success) {
          throw replayDivergedError({
            threadId: params.threadId,
            reason: 'schema_changed',
            diff: {
              expected: {
                schemaVersion: 1,
              },
              actual: raw,
            },
          });
        }
        recorded = frameworkCast<CassetteTurnDocument>(parsed.data);
      }
    } catch (error) {
      if (
        params.rootContextId &&
        this.activeRootThreads.get(params.threadId) === params.rootContextId
      ) {
        this.activeRootThreads.delete(params.threadId);
      }
      this.turnCursors.set(params.threadId, cursor);
      throw error;
    } finally {
      this.openingThreads.delete(params.threadId);
    }

    const read = this.readTurnKeys.get(params.threadId) ?? new Set<string>();
    read.add(turnKey);
    this.readTurnKeys.set(params.threadId, read);

    const session = new CassetteTurnSession(
      this,
      params.threadId,
      turnKey,
      cursor,
      recorded,
      params.messageCount,
    );
    // Carry thread-level replayed effects, connections, and ACP sessions across turns.
    for (const eff of this.threadEffects.get(params.threadId) ?? []) {
      session.replayedEffects.set(`prior:${eff}`, eff);
    }
    for (const c of this.threadConnections.get(params.threadId) ?? []) {
      session.replayedConnections.add(c);
    }
    for (const a of this.threadAcpSessions.get(params.threadId) ?? []) {
      session.replayedAcpSessions.add(a);
    }
    this.activeTurnSessions.set(params.threadId, session);
    return session;
  }

  /** Currently active turn session for `threadId`, if any. */
  activeTurnOf(threadId: string): CassetteTurnSession | undefined {
    return this.activeTurnSessions.get(threadId);
  }

  /** Active root context id owning `threadId`'s turn, if any. */
  activeRootOf(threadId: string): string | undefined {
    return this.activeRootThreads.get(threadId);
  }

  /** Release the active turn for `threadId` after it completes, fails, or stays held. */
  closeTurn(
    threadId: string,
    outcome: 'committed' | 'failed' | 'held',
    err?: NoeticErrorImpl,
  ): void {
    const session = this.activeTurnSessions.get(threadId);
    if (session && outcome === 'committed') {
      if (session.replayedEffects.size > 0) {
        const effs = this.threadEffects.get(threadId) ?? new Set<string>();
        for (const eff of session.replayedEffects.values()) {
          effs.add(eff);
        }
        this.threadEffects.set(threadId, effs);
      }
      const conns = this.threadConnections.get(threadId) ?? new Set<string>();
      for (const c of session.replayedConnections) {
        conns.add(c);
      }
      this.threadConnections.set(threadId, conns);
      const acps = this.threadAcpSessions.get(threadId) ?? new Set<string>();
      for (const a of session.replayedAcpSessions) {
        acps.add(a);
      }
      this.threadAcpSessions.set(threadId, acps);
    }
    if (outcome !== 'committed') {
      if (session && outcome === 'held') {
        session.abandoned = true;
      }
      this.incompleteThreads.add(threadId);
    }
    const strictErr = err ?? (outcome === 'held' ? session?.latchedStrictError : undefined);
    if (strictErr && this.strict) {
      this.unobservedStrictErrors.set(threadId, strictErr);
    }
    this.activeTurnSessions.delete(threadId);
    this.activeRootThreads.delete(threadId);
  }

  /** Record a strict-mode error before a turn session is created (e.g. `openTurn` failure). */
  recordStrictError(threadId: string, err: NoeticErrorImpl): void {
    if (this.strict && !this.unobservedStrictErrors.has(threadId)) {
      this.unobservedStrictErrors.set(threadId, err);
    }
  }

  /** Mark a strict error as observed (e.g. delivered to `getAgentResponse`). */
  markStrictErrorObserved(threadId: string): void {
    this.unobservedStrictErrors.delete(threadId);
  }

  /** Verify that an existing `meta` document parses under schemaVersion 1 before any write. */
  async validateMeta(threadId: string): Promise<void> {
    const raw = await this.storage.get<unknown>(cassetteMetaKey(threadId));
    if (raw === null) {
      return;
    }
    const parsed = CassetteMetaDocumentSchema.safeParse(raw);
    if (!parsed.success) {
      throw replayDivergedError({
        threadId,
        reason: 'schema_changed',
        diff: {
          expected: {
            schemaVersion: 1,
          },
          actual: raw,
        },
      });
    }
  }

  /** Persist a turn document and update `meta` (truncating trailing turns on divergence). */
  async commitTurn(params: {
    threadId: string;
    turnKey: string;
    turnIndex: number;
    doc: CassetteTurnDocument;
    diverged: boolean;
  }): Promise<void> {
    const { threadId, turnKey, turnIndex, doc, diverged } = params;
    if (this.strict) {
      return;
    }
    await this.storage.set(cassetteTurnKey(threadId, turnKey), doc);

    const metaKey = cassetteMetaKey(threadId);
    let toDelete: string[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const prevRaw = await this.storage.get<unknown>(metaKey);
      let prevMeta: CassetteMetaDocument | null = null;
      if (prevRaw !== null) {
        const prevParsed = CassetteMetaDocumentSchema.safeParse(prevRaw);
        if (!prevParsed.success) {
          throw replayDivergedError({
            threadId,
            reason: 'schema_changed',
            diff: {
              expected: {
                schemaVersion: 1,
              },
              actual: prevRaw,
            },
          });
        }
        prevMeta = prevParsed.data;
      }

      const existingKeys = prevMeta
        ? [
            ...prevMeta.turnKeys,
          ]
        : [];
      const idx = existingKeys.indexOf(turnKey);
      let nextKeys: string[];
      toDelete = [];

      if (idx === -1) {
        if (turnIndex < existingKeys.length) {
          nextKeys = [
            ...existingKeys.slice(0, turnIndex),
            turnKey,
          ];
          toDelete = existingKeys.slice(turnIndex);
        } else {
          nextKeys = [
            ...existingKeys,
            turnKey,
          ];
        }
      } else if (diverged) {
        nextKeys = existingKeys.slice(0, idx + 1);
        toDelete = existingKeys.slice(idx + 1);
      } else {
        nextKeys = existingKeys;
      }

      if (
        prevMeta !== null &&
        prevMeta.turnKeys.length === nextKeys.length &&
        prevMeta.turnKeys.every((k, i) => k === nextKeys[i])
      ) {
        break;
      }

      const nextMeta: CassetteMetaDocument = {
        schemaVersion: 1,
        turnKeys: nextKeys,
      };

      if (this.storage.swap) {
        const ok = await this.storage.swap(metaKey, prevMeta, nextMeta);
        if (ok) {
          break;
        }
        if (attempt === 1) {
          throw new NoeticConfigError({
            code: 'CASSETTE_CONCURRENT_ROOT',
            message: `Concurrent cassette metadata write detected for thread '${threadId}'.`,
            hint: 'Ensure only one harness writes to a given cassette threadId at a time.',
          });
        }
      } else {
        await this.storage.set(metaKey, nextMeta);
        break;
      }
    }

    for (const staleKey of toDelete) {
      await this.storage.delete(cassetteTurnKey(threadId, staleKey));
    }
  }

  /** Merge and persist staged embed vectors for `threadId`. */
  async flushEmbeds(threadId: string, staged: ReadonlyMap<string, number[]>): Promise<void> {
    if (this.strict || staged.size === 0) {
      return;
    }
    const key = cassetteEmbedsKey(threadId);
    const raw = await this.storage.get<unknown>(key);
    const parsed = raw ? CassetteEmbedsDocumentSchema.safeParse(raw) : null;
    const cache: Record<string, number[]> = parsed?.success
      ? {
          ...parsed.data.entries,
        }
      : {};
    for (const [h, vec] of staged) {
      cache[h] = vec;
    }
    const sorted: Record<string, number[]> = {};
    for (const k of Object.keys(cache).sort()) {
      sorted[k] = cache[k]!;
    }
    const doc: CassetteEmbedsDocument = {
      schemaVersion: 1,
      entries: sorted,
    };
    await this.storage.set(key, doc);
  }

  /** Per-text content-hashed embed memoization (spec 39). */
  async memoizeEmbed(
    turn: CassetteTurnSession,
    texts: string[],
    embed: (missing: string[]) => Promise<number[][]>,
  ): Promise<number[][]> {
    const threadId = turn.threadId;
    const key = cassetteEmbedsKey(threadId);
    const raw = await this.storage.get<unknown>(key);
    const parsed = raw ? CassetteEmbedsDocumentSchema.safeParse(raw) : null;
    const cache: Record<string, number[]> = parsed?.success
      ? {
          ...parsed.data.entries,
        }
      : {};
    for (const [h, vec] of turn.pendingEmbeds) {
      cache[h] = vec;
    }

    const hashes = texts.map((t) => hashText(t));
    const missingIndices: number[] = [];
    const missingTexts: string[] = [];
    for (let i = 0; i < texts.length; i++) {
      if (cache[hashes[i]!] === undefined) {
        missingIndices.push(i);
        missingTexts.push(texts[i]!);
      }
    }

    if (missingTexts.length > 0) {
      if (this.strict) {
        const err = replayDivergedError({
          threadId,
          reason: 'live_call_blocked',
          diff: {
            expected: 'cached embed vector',
            actual: {
              missingTexts,
            },
          },
        });
        turn.latchStrict(err);
        throw err;
      }
      const computed = await embed(missingTexts);
      for (let i = 0; i < missingIndices.length; i++) {
        const idx = missingIndices[i]!;
        const vec = computed[i]!;
        const hash = hashes[idx]!;
        cache[hash] = vec;
        turn.pendingEmbeds.set(hash, vec);
      }
    }

    return hashes.map((h) => cache[h]!);
  }

  /** Delete every cassette key for `threadId` and reset its turn cursor to 0 (no-op in strict mode). */
  async forget(threadId: string): Promise<void> {
    if (this.strict) {
      return;
    }
    const prefix = cassettePrefix(threadId);
    const keys = await this.storage.list(prefix);
    for (const k of keys) {
      await this.storage.delete(k);
    }
    this.turnCursors.delete(threadId);
    this.readTurnKeys.delete(threadId);
    this.incompleteThreads.delete(threadId);
    this.unobservedStrictErrors.delete(threadId);
    this.threadEffects.delete(threadId);
    this.threadConnections.delete(threadId);
    this.threadAcpSessions.delete(threadId);
  }

  /**
   * Called from `harness.close()` after draining non-held sessions and pending root runs:
   * rethrows any unobserved strict error and checks for unconsumed trailing turns.
   */
  async verifyStrictClose(): Promise<void> {
    if (!this.strict) {
      return;
    }
    const firstErr = this.unobservedStrictErrors.values().next().value;
    if (firstErr) {
      this.unobservedStrictErrors.clear();
      throw firstErr;
    }
    for (const [threadId, read] of this.readTurnKeys) {
      if (this.incompleteThreads.has(threadId)) {
        continue;
      }
      const raw = await this.storage.get<unknown>(cassetteMetaKey(threadId));
      if (raw === null) {
        continue;
      }
      const parsed = CassetteMetaDocumentSchema.safeParse(raw);
      if (!parsed.success) {
        throw replayDivergedError({
          threadId,
          reason: 'schema_changed',
          diff: {
            expected: {
              schemaVersion: 1,
            },
            actual: raw,
          },
        });
      }
      const unread = parsed.data.turnKeys.filter((k) => !read.has(k));
      if (unread.length > 0) {
        throw replayDivergedError({
          threadId,
          reason: 'unconsumed_turns',
          diff: {
            expected: unread,
            actual: [],
          },
        });
      }
    }
  }
}

/** @internal Helper to safely clone `ctx.state` for structural mutation detection. */
export function safeCloneState(state: unknown):
  | {
      ok: true;
      value: unknown;
    }
  | {
      ok: false;
    } {
  try {
    return {
      ok: true,
      value: structuredClone(state),
    };
  } catch {
    return {
      ok: false,
    };
  }
}

/** @internal Cast helper for reapplying recorded `appendedItems`. */
export function asRecordedItems(raw: unknown[] | undefined): Item[] {
  return raw ? frameworkCast<Item[]>(raw) : [];
}

//#endregion
