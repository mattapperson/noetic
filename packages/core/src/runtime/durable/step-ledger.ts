/**
 * The step completion ledger: what a resumed execution replays instead of re-running.
 *
 * The frontier records which steps were IN FLIGHT at snapshot time; it says nothing
 * about which ones finished, and a finished step leaves no trace once `leaveStep` drops
 * it. Resume therefore needs a separate record — and it must carry each step's OUTPUT,
 * not merely a "done" flag: steps consume the previous step's value, and a `callModel` step
 * re-run to catch up produces a different one than the rest of the run already saw.
 *
 * Entries are stored one key per step so appends are O(1). Folding the whole ledger
 * into the single `execution:<id>:snapshot` key would rewrite a growing blob on every
 * step — O(n²) bytes over a run.
 *
 * An entry's key is one of two forms (spec 23a § Identity). By default it is the step's
 * execution path (`ContextImpl.currentPath()`): positional, so a resumed run lines up
 * recorded outputs with steps by where they ran. A step with a `replayKey` is keyed
 * `key:<replayKey>` instead: content-addressed, so it finds its output wherever it
 * runs. A `durable: false` step has no key and is never recorded.
 *
 * An entry also carries what replay must put back: the items the step appended to its
 * context's item log (a checkpoint holds the log as it stood when the run began, so the
 * replayed steps rebuild the rest), and a hash of the step's input, so a step whose input
 * changed since it was recorded runs again instead of replaying an answer to a
 * different question.
 *
 * Sharding bounds the cost of one append but not the total, so retention is bounded on
 * two axes (`StepLedgerRetention`): an oversized entry is dropped rather than written,
 * and once `maxEntries` are live nothing more is recorded. Entries beneath a parent that
 * recorded are pruned, since a resumed run replays the parent without descending, so the
 * live count tracks the open part of the run rather than its length. Both degradations
 * are safe by construction — a missing entry re-runs its step, which costs work rather
 * than correctness.
 */

import type { StorageAdapter } from '@noetic-tools/context';
import { storageGetMany } from '@noetic-tools/context';
import type { PathResult, StorageGuard } from '@noetic-tools/types';
import { NoeticConfigError, NoeticErrorImpl } from '@noetic-tools/types';
import { z } from 'zod';
import { NamespaceLayersSchema } from '../../types/checkpoint';
import { hashText } from '../../util/hash-text';
import { isBeneath, Parking } from './parking';
import { ledgerWriteFailed, turnStorage } from './turn-storage';

//#region Fence

/**
 * @internal
 * What the step ledger needs from a lease: the term to tag entries with, and a
 * way to stop the turn when a write proves another harness took over.
 */
export interface LedgerFence {
  readonly term: number;
  /** The holder's name in the lease, stamped on what it records. */
  readonly holder?: string;
  /** Throws `lease_lost` once the lease is lost or has run past `heldUntil`. */
  assert(): void;
  /**
   * `assert`, after reading the lease back from storage. A holder whose clock runs
   * slow can believe it still holds a lease another harness has taken; the stored
   * term settles it. Costs one read, so it guards what must not be repeated.
   */
  verify(): Promise<void>;
  /** Whether the turn handed the lease back itself when it ended, rather than lost it. */
  wasReleased?(): Promise<boolean>;
  /** Test the current stored lease inside the storage owner. */
  owns?(
    stored: unknown,
    caller: {
      executionId: string;
      path: readonly string[];
    },
  ): boolean;
  writeGuard?(executionId?: string, allowCancelled?: boolean): StorageGuard | undefined;
  cancel?(path?: readonly string[]): Promise<void> | undefined;
  /** Marks the lease lost and returns the error to throw. */
  lose(reason: string): NoeticErrorImpl;
}

//#endregion

//#region Entry

/** Marks a ledger key as a step's `replayKey` rather than its execution path. */
export const REPLAY_KEY_PREFIX = 'key:';
const HISTORY_PREFIX = 'namespace-history:';

/** @public One completed step, keyed by its execution path or its `key:` replay key. */
export const StepLedgerEntrySchema = z.object({
  /**
   * Ledger key: the execution path (`ContextImpl.currentPath()`, unique per dispatch)
   * or `key:<replayKey>` for a step that sets `replayKey`.
   */
  path: z.string().min(1),
  /** The execution paths of the steps kept under this `key:` replay key. */
  positions: z.array(z.string()).optional(),
  stepId: z.string(),
  kind: z.string(),
  /** Replayed verbatim in place of re-running the step. */
  output: z.unknown(),
  /**
   * Hash of the step's input when it ran (`hashStepInput`). Replay requires the new
   * dispatch's input to hash the same. Absent when the input could not be encoded.
   */
  inputHash: z.string().optional(),
  contextNamespace: z.string().optional(),
  namespaceOwner: z.string().optional(),
  /** Items the step appended to its context's item log, re-appended on replay. */
  items: z.array(z.unknown()).optional(),
  itemNamespaces: z
    .array(
      z
        .tuple([
          z.string(),
          z.string(),
        ])
        .nullable(),
    )
    .optional(),
  namespaceState: z
    .object({
      layers: NamespaceLayersSchema,
      owner: z.string().optional(),
      marks: z.record(z.string(), z.number().int().nonnegative()).optional(),
      targets: z
        .record(
          z.string(),
          z.array(
            z.tuple([
              z.string(),
              z.string(),
            ]),
          ),
        )
        .optional(),
      storage: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
  /**
   * Indices into `items` of emitted items. Named completions repair missing
   * display on replay, and `emitItemsOnReplay` opts into full re-emission.
   */
  streamed: z.array(z.number().int().nonnegative()).optional(),
  /** Named completions with independent display IDs or history in an isolated child. */
  displayItems: z.array(z.unknown()).optional(),
  /**
   * How many times the body of a JSON workflow `loop` node ran, so a replayed
   * loop still answers `$runs` (spec 33 § The Input).
   */
  runs: z.number().int().nonnegative().optional(),
  /**
   * The connections the step (or anything beneath it) used, each with the identity
   * it had (spec 35 § Durability). A resumed run discards the ledger from the first
   * entry whose connection was replaced since.
   */
  connections: z
    .array(
      z.object({
        name: z.string(),
        surface: z.string(),
        instance: z.string(),
        /** The result holds for any instance of the surface: a `wait` that replays from a cursor. */
        anyInstance: z.literal(true).optional(),
      }),
    )
    .optional(),
  /** Message ids of the steers the step, or one beneath it, took off the thread's queue. */
  steers: z.array(z.string()).optional(),
  completedAt: z.string(),
  /**
   * The lease term of the harness that wrote the entry (spec 23 § One writer per
   * turn). Absent on storage that cannot compare-and-set. An entry with a lower term
   * than one recorded before it was written by a harness that had been replaced, and
   * is ignored.
   */
  term: z.number().int().nonnegative().optional(),
  /** The lease holder that wrote the entry: the harness's name in its lease. */
  holder: z.string().optional(),
  /** The flow version the step ran under, when the harness names one (spec 23 § Versions). */
  version: z.string().optional(),
  /**
   * The step, or one beneath it, had a lasting effect: a `durable` tool, or a
   * connection operation marked `once` or `effects`. A turn resumed under another
   * version stops rather than discard such an entry.
   */
  effect: z.boolean().optional(),
});

/** What a ledger entry leaves behind once it is pruned: its trail mark. */
const TrailStubSchema = StepLedgerEntrySchema.pick({
  path: true,
  stepId: true,
  kind: true,
  completedAt: true,
  term: true,
  holder: true,
  version: true,
}).extend({
  receipt: z.unknown().optional(),
});

/** @public A pruned entry's trail mark, as stored. */
export type StepTrailStub = z.infer<typeof TrailStubSchema>;

/** Storage key prefix of one execution's trail: what its pruned ledger entries left. */
export function stepTrailPrefix(executionId: string): string {
  return `execution:${executionId}:trail:`;
}

/** The receipt an effect's output carries, when it has one. */
function receiptOf(output: unknown): unknown {
  if (typeof output !== 'object' || output === null || !('receipt' in output)) {
    return undefined;
  }
  return output.receipt;
}

/** The trail mark of an entry. */
export function stubOf(entry: StepLedgerEntry): StepTrailStub {
  const receipt = receiptOf(entry.output);
  return {
    path: entry.path,
    stepId: entry.stepId,
    kind: entry.kind,
    completedAt: entry.completedAt,
    ...(entry.term === undefined
      ? {}
      : {
          term: entry.term,
        }),
    ...(entry.holder === undefined
      ? {}
      : {
          holder: entry.holder,
        }),
    ...(entry.version === undefined
      ? {}
      : {
          version: entry.version,
        }),
    ...(receipt === undefined
      ? {}
      : {
          receipt,
        }),
  };
}

/** @public A completed step recorded for replay. */
export type StepLedgerEntry = z.infer<typeof StepLedgerEntrySchema>;

/** @public A connection a ledger entry used, with the identity it had then. */
export type StepLedgerConnectionUse = NonNullable<StepLedgerEntry['connections']>[number];

/** @public A replayable entry's connection uses, in recording order. */
export interface StepLedgerConnectionUses {
  readonly seq: number;
  readonly path: string;
  readonly uses: ReadonlyArray<StepLedgerConnectionUse>;
}

//#endregion

//#region Retention

/**
 * @public
 * Bounds on what one execution's ledger retains. Both caps degrade resume rather than
 * break it: a step with no entry simply runs again, so the worst case is repeated work
 * (and repeated side effects — see `specs/23a-step-level-resume` § "The side-effect
 * boundary"), never a replayed value that disagrees with the recorded run.
 */
export interface StepLedgerRetention {
  /**
   * Largest entry that will be recorded, in UTF-8 bytes of the JSON encoding of the
   * step's output, appended items, and named context receipts. A step whose entry exceeds this is not
   * recorded at all and re-runs on resume. Keeps one
   * entry inside the per-value limit real storage backends impose (128 KiB on several)
   * instead of failing the write. Pass `Infinity` to record any size. The result of a
   * path of an open graph (`onFailure: 'hold'`) is recorded whatever its size, and so is
   * what a step in such a path gave in a named context.
   *
   * Defaults to `DEFAULT_STEP_LEDGER_RETENTION.maxEntryBytes` (128 KiB).
   */
  maxEntryBytes?: number;
  /**
   * Most live entries for one execution. Once the cap is reached nothing more is
   * recorded, so resume replays the head of the run and runs the rest again. A
   * parent's receipt replaces the child entries it carries. Standalone named
   * history receipts still count toward the cap; results of an open graph's paths do
   * not, and those and what a step in such a path gave in a named context are recorded past it. Pass `Infinity` to record without limit.
   *
   * Defaults to `DEFAULT_STEP_LEDGER_RETENTION.maxEntries` (1000).
   */
  maxEntries?: number;
}

/** @public Retention applied when a harness does not configure `stepLedgerRetention`. */
export const DEFAULT_STEP_LEDGER_RETENTION = {
  maxEntryBytes: 128 * 1024,
  maxEntries: 1e3,
} as const satisfies Required<StepLedgerRetention>;

/**
 * @public
 * Fill in defaults and reject nonsense. Validating loudly matters because every
 * misconfiguration here fails *silently* at runtime — a negative cap would drop every
 * entry and the run would look fine while resuming nothing.
 *
 * @throws NoeticConfigError `code: 'STEP_LEDGER_RETENTION_INVALID'`
 */
export function resolveStepLedgerRetention(
  retention?: StepLedgerRetention,
): Required<StepLedgerRetention> {
  const resolved = {
    maxEntryBytes: retention?.maxEntryBytes ?? DEFAULT_STEP_LEDGER_RETENTION.maxEntryBytes,
    maxEntries: retention?.maxEntries ?? DEFAULT_STEP_LEDGER_RETENTION.maxEntries,
  };
  for (const [field, value] of Object.entries(resolved)) {
    if (value === Number.POSITIVE_INFINITY) {
      continue;
    }
    if (!Number.isFinite(value) || value < 1) {
      throw new NoeticConfigError({
        code: 'STEP_LEDGER_RETENTION_INVALID',
        message: `stepLedgerRetention.${field} must be a positive number or Infinity (received ${String(value)}).`,
        hint: 'Omit the field to accept the default, or pass Infinity to disable the cap.',
      });
    }
  }
  return resolved;
}

/**
 * Whether `json` fits `cap` UTF-8 bytes. A UTF-16 code unit encodes to between 1 and 3
 * UTF-8 bytes (a surrogate pair is 2 units → 4 bytes, i.e. 2 per unit), so string
 * length brackets the byte count and decides most calls without encoding a megabyte
 * of output just to measure it.
 */
function fitsByteCap(json: string, cap: number): boolean {
  if (json.length > cap) {
    return false;
  }
  if (json.length * 3 <= cap) {
    return true;
  }
  return new TextEncoder().encode(json).length <= cap;
}

//#endregion

//#region Input hash

/**
 * @internal
 * A short, stable hash of a step input's JSON encoding, or undefined when the input
 * cannot be encoded (a cycle, a `BigInt`). A replayed output becomes the next step's
 * input after a JSON round trip, and `JSON.stringify` gives the same text for a value
 * and its round-tripped copy, so a resumed run hashes the same inputs the first run did.
 */
export function hashStepInput(input: unknown): string | undefined {
  let json: string | undefined;
  try {
    json = JSON.stringify(input);
  } catch {
    return undefined;
  }
  return hashText(json ?? 'undefined');
}

//#endregion

//#region Store

/** Storage key prefix owning every ledger entry for one execution. */
export function stepLedgerPrefix(executionId: string): string {
  return `execution:${executionId}:ledger:`;
}

/**
 * @public
 * Everything one execution's ledger recovered from storage: the entries available for
 * replay plus the sequence bookkeeping a further append needs. `nextSeq` cannot be
 * derived from `entries.size` — pruning leaves gaps, and reusing a live sequence number
 * would overwrite an entry the resumed run still has to replay.
 */
export interface StepLedgerWindow {
  /** Recovered entries, keyed by execution path. Corrupt rows are skipped. */
  entries: Map<string, StepLedgerEntry>;
  /** Sequence number holding each recovered path, so pruning can delete it. */
  seqs: Map<string, number>;
  /** Sequence number the next append takes: highest recorded, plus one. */
  nextSeq: number;
}

/**
 * @public
 * Durable append-only ledger for one harness's executions. Backed by the same
 * `StorageAdapter` as the checkpoint store; it reserves the `:ledger:` suffix that
 * `CheckpointKeys` already sets aside.
 *
 * The store owns the key layout only. Retention policy lives in `StepLedger`, which
 * holds the per-execution sequence cursor that eviction needs.
 */
export interface StepLedgerStore {
  /** Record a completed step. Sequence numbers order entries within an execution. */
  append: (executionId: string, seq: number, entry: StepLedgerEntry) => Promise<void>;
  /**
   * Record a completed step only when nothing holds its sequence number. Resolves
   * undefined when the entry was stored, else what is in the way. Present only on
   * storage that can compare-and-set.
   */
  claim?: (
    executionId: string,
    seq: number,
    entry: StepLedgerEntry,
  ) => Promise<StepLedgerClaimConflict | undefined>;
  /** Replace what `claim` found in the way. Resolves false when it changed meanwhile. */
  replace?: (at: StepLedgerSlot, conflict: StepLedgerClaimConflict) => Promise<boolean>;
  /** Save a receipt only while the guard holds at the storage owner. */
  claimGuarded?: (at: StepLedgerSlot, guard: StorageGuard, from?: string) => Promise<boolean>;
  /** Drop one entry by sequence number. No-op when the key is absent. */
  delete: (executionId: string, seq: number) => Promise<void>;
  /** Keep the trail mark of an entry that is being pruned (spec 23 § The trail). */
  mark: (executionId: string, seq: number, stub: StepTrailStub) => Promise<void>;
  /** An execution's trail marks, oldest first. They outlive `clear`. */
  trail: (executionId: string) => Promise<StepTrailStub[]>;
  /** Everything recorded for an execution, plus its sequence bounds. */
  load: (executionId: string) => Promise<StepLedgerWindow>;
  /** Drop an execution's ledger (paired with `CheckpointStore.clear`). */
  clear: (executionId: string) => Promise<void>;
}

/** @public An entry and the sequence number it goes at. */
export interface StepLedgerSlot {
  readonly executionId: string;
  readonly seq: number;
  readonly entry: StepLedgerEntry;
}

/** @public What already held a sequence number a ledger tried to claim. */
export interface StepLedgerClaimConflict {
  /** The stored value, as read. */
  readonly raw: unknown;
  /** Its lease term, or undefined when it carries none or does not parse. */
  readonly term: number | undefined;
}

/** Zero-pad so lexicographic key order matches dispatch order under `list()`. */
function seqKey(executionId: string, seq: number): string {
  return `${stepLedgerPrefix(executionId)}${String(seq).padStart(8, '0')}`;
}

/** Whether any of `places` is `path` or beneath it. */
function isAnyWithin(places: Iterable<string>, path: string): boolean {
  for (const place of places) {
    if (place === path || isBeneath(place, path)) {
      return true;
    }
  }
  return false;
}

/** The sequence number a ledger key carries, or null when the suffix is not one. */
function seqFromKey(executionId: string, key: string): number | null {
  const prefix = stepLedgerPrefix(executionId);
  if (!key.startsWith(prefix)) {
    return null;
  }
  const seq = Number(key.slice(prefix.length));
  return Number.isInteger(seq) && seq >= 0 ? seq : null;
}

/** Read an execution's ledger back, skipping rows that cannot be replayed. */
async function loadLedgerWindow(
  storage: StorageAdapter,
  executionId: string,
): Promise<StepLedgerWindow> {
  const keys = await storage.list(stepLedgerPrefix(executionId));
  /* One batch read, not one round trip per completed step. Recovery is the
   * moment a network-backed adapter can least afford an N+1. */
  const raws = await storageGetMany<unknown>(storage, keys);
  const entries = new Map<string, StepLedgerEntry>();
  /* The next sequence number comes from the KEYS, not the parsed rows: a row that
   * fails to parse still occupies its key, so it must not be handed back out. */
  let highestSeq = -1;
  /* The highest lease term seen so far, in sequence order. An entry with a lower
   * term after it came from a harness that had already been replaced. */
  let highestTerm = -1;
  const seqs = new Map<string, number>();
  // Walk the keys sorted: `seqKey`'s zero-padding makes key order dispatch order,
  // and a later entry at a path must win over an earlier one.
  for (const key of [
    ...keys,
  ].sort()) {
    const seq = seqFromKey(executionId, key);
    if (seq !== null) {
      highestSeq = Math.max(highestSeq, seq);
    }
    const raw = raws.get(key);
    if (raw === undefined || seq === null) {
      continue;
    }
    const parsed = StepLedgerEntrySchema.safeParse(raw);
    if (!parsed.success) {
      /* A row we cannot read is a step we cannot replay — it simply re-runs.
       * Dropping it is safe; failing the resume over it would not be. */
      console.warn(`StepLedger: discarding unreadable entry "${key}": ${parsed.error.message}`);
      continue;
    }
    const term = parsed.data.term;
    if (term !== undefined && term < highestTerm) {
      continue;
    }
    highestTerm = Math.max(highestTerm, term ?? -1);
    entries.set(parsed.data.path, parsed.data);
    seqs.set(parsed.data.path, seq);
  }
  // Trail marks are kept under the sequence number of the entry they came
  // from. A new entry must not take a number a mark already has, or its own
  // mark would one day overwrite that one.
  for (const key of await storage.list(stepTrailPrefix(executionId))) {
    const seq = Number(key.slice(stepTrailPrefix(executionId).length));
    if (Number.isInteger(seq)) {
      highestSeq = Math.max(highestSeq, seq);
    }
  }
  return {
    entries,
    seqs,
    nextSeq: highestSeq + 1,
  };
}

export function createStepLedgerStore(opts: { storage: StorageAdapter }): StepLedgerStore {
  const { storage } = opts;
  const swap = storage.swap?.bind(storage);
  const swapGuarded = storage.swapGuarded?.bind(storage);
  return {
    append: async (executionId, seq, entry) => {
      await storage.set(seqKey(executionId, seq), entry);
    },
    ...(swap
      ? {
          claim: async (executionId, seq, entry) => {
            const key = seqKey(executionId, seq);
            if (await swap(key, null, entry)) {
              return undefined;
            }
            const raw = await storage.get<unknown>(key);
            const parsed = StepLedgerEntrySchema.safeParse(raw);
            return {
              raw,
              term: parsed.success ? parsed.data.term : undefined,
            };
          },
          replace: (at, conflict) => swap(seqKey(at.executionId, at.seq), conflict.raw, at.entry),
        }
      : {}),
    ...(swapGuarded && {
      async claimGuarded({ executionId, seq, entry }, guard, from) {
        const key = seqKey(executionId, seq);
        const prev = await storage.get<unknown>(key);
        const prior = StepLedgerEntrySchema.safeParse(prev);
        const same = prior.success && prior.data.path === from;
        const newer = prior.success && (prior.data.term ?? -1) >= (entry.term ?? -1);
        if (from === undefined ? newer : !same) {
          return false;
        }
        return swapGuarded({
          key,
          prev,
          next: entry,
          guard,
        });
      },
    }),
    delete: async (executionId, seq) => {
      await storage.delete(seqKey(executionId, seq));
    },
    mark: async (executionId, seq, stub) => {
      await storage.set(`${stepTrailPrefix(executionId)}${String(seq).padStart(8, '0')}`, stub);
    },
    trail: async (executionId) => {
      const keys = (await storage.list(stepTrailPrefix(executionId))).sort();
      const raws = await storageGetMany<unknown>(storage, keys);
      const marks: StepTrailStub[] = [];
      for (const key of keys) {
        const parsed = TrailStubSchema.safeParse(raws.get(key));
        if (parsed.success) {
          marks.push(parsed.data);
        }
      }
      return marks;
    },
    load: (executionId) => loadLedgerWindow(storage, executionId),
    clear: async (executionId) => {
      const keys = await storage.list(stepLedgerPrefix(executionId));
      for (const key of keys) {
        await storage.delete(key);
      }
    },
  };
}

//#endregion

//#region Ledger

/** @public What retention did to one execution's ledger. Observable for host logging. */
export interface StepLedgerStats {
  /** Paths recorded. A record that replaces the entry at its path counts no more. */
  recorded: number;
  /** Entries whose step data exceeded `maxEntryBytes`. */
  droppedOversize: number;
  /**
   * Entries not written because their output does not survive JSON encoding. The result of a
   * path of an open graph is not counted: its path is held, with the reason.
   */
  droppedUnserialisable: number;
  /** Entries not written because `maxEntries` were already live. */
  droppedFull: number;
  /** Entries deleted because a parent above them recorded. */
  pruned: number;
}

/** Why an entry is not recorded, as the count it goes to, and in words. */
interface Refusal {
  readonly reason: 'droppedOversize' | 'droppedUnserialisable' | 'droppedFull';
  readonly message: string;
  readonly path: string;
}

/** What a recorded step leaves for replay: the step's identity and input hash. */
export interface StepLedgerMatch {
  id: string;
  kind: string;
  inputHash: string | undefined;
  contextNamespace?: string;
  namespaceOwner?: string;
}

/**
 * @public
 * The in-memory ledger a single execution carries: entries recovered from a previous
 * run (available for replay) plus the sequence counter for newly recorded ones.
 *
 * Shared by reference across inParallel/spawn children so one execution has one ledger —
 * path keys are globally unique across the step tree, so a flat map is correct. That
 * sharing is also why retention lives here rather than in the store: the live set that
 * the entry cap counts belongs to the execution, not to the harness.
 */
export class StepLedger {
  /** Recovered entries, by path. */
  private readonly replayable = new Map<string, StepLedgerEntry>();
  private readonly history = new Map<number, StepLedgerEntry>();
  /** Sequence number holding each live entry, recovered or recorded, by path. */
  private readonly live = new LiveEntries();
  /** Connections used at each path this run, attached to the entry recorded there or above. */
  private readonly connectionNotes = new Map<string, StepLedgerConnectionUse[]>();
  /** Steers taken at each path this run, attached likewise. */
  private readonly steerNotes = new Map<string, Set<string>>();
  /** Sequence number the next recorded entry takes. */
  private seq: number;
  private readonly store?: StepLedgerStore;
  /** The execution its entries are kept under: a detached spawn's is its own, not the turn's. */
  readonly executionId: string;
  private readonly retention: Required<StepLedgerRetention>;
  /** Which steps are in flight, and whether the turn may park (spec 23 § Parked turns). */
  readonly parking = new Parking();
  /** The lease this execution writes under, once the turn has taken one. */
  private held: LedgerFence | undefined;
  /** The flow version entries are recorded under, when the harness names one. */
  private version: string | undefined;
  /** A host accepted that this resume may discard effects recorded under another version. */
  private accepts: boolean | string = false;
  /** Paths noted as having a lasting effect, until the entry there records. */
  private readonly effects = new Set<string>();
  /** Every live entry, by path: what its trail mark is made from when it is pruned. */
  private readonly entries = new Map<string, StepLedgerEntry>();
  /** Where the steps behind each `key:` entry sit: more than one may share a key. */
  private readonly keyedAt = new Map<string, Set<string>>();
  /** Places whose step's result is kept whatever the retention: see `keepResultsOf`. */
  private readonly resultPlaces = new Set<string>();
  /** The entries that hold those results. */
  private readonly results = new Set<string>();
  /** Why the result of the step at such a place is not stored, until it is asked. */
  private readonly lostResults = new Map<string, Error>();
  private restored = false;
  private readonly counts: StepLedgerStats = {
    recorded: 0,
    droppedOversize: 0,
    droppedUnserialisable: 0,
    droppedFull: 0,
    pruned: 0,
  };

  constructor(opts: {
    executionId: string;
    store?: StepLedgerStore;
    /** What `StepLedgerStore.load` recovered. Absent on a fresh execution. */
    recovered?: StepLedgerWindow;
    retention?: StepLedgerRetention;
  }) {
    this.executionId = opts.executionId;
    this.store = opts.store;
    this.retention = resolveStepLedgerRetention(opts.retention);
    this.seq = 0;
    if (opts.recovered) {
      this.adopt(opts.recovered);
    }
  }

  /**
   * Take what storage now holds for this execution in place of what this ledger has
   * in memory — for a run retried in place, which replays what was stored.
   */
  adopt(recovered: StepLedgerWindow): void {
    this.restored = true;
    this.replayable.clear();
    this.entries.clear();
    this.keyedAt.clear();
    this.history.clear();
    for (const [path, entry] of recovered.entries) {
      if (entry.positions) {
        this.keyedAt.set(path, new Set(entry.positions));
      }
      if (!path.startsWith(HISTORY_PREFIX)) {
        this.replayable.set(path, entry);
      }
      this.entries.set(path, entry);
      const seq = recovered.seqs.get(path);
      if (entry.namespaceState && seq !== undefined) {
        this.history.set(seq, entry);
      }
    }
    this.live.clear();
    for (const [path, seq] of recovered.seqs) {
      this.live.set(path, seq);
    }
    this.seq = Math.max(this.seq, recovered.nextSeq);
  }

  /** A recovered run may have pending intents even when its ledger is empty. */
  get mayHavePending(): boolean {
    return this.restored;
  }

  /**
   * Write under `fence` from here on: entries carry its term, a sequence number is
   * claimed rather than set, and a write that fails stops the turn instead of being
   * logged (spec 23 § One writer per turn, § Fail-stop).
   */
  fence(fence: LedgerFence): void {
    this.held = fence;
  }

  /** Record entries under flow version `version` from here on (spec 23 § Versions). */
  runAs(version: string | undefined): void {
    this.version = version;
  }

  get flowVersion(): string | undefined {
    return this.version;
  }

  /**
   * Let this resume discard effects recorded under another version: the host looked
   * at a stuck turn and chose to go on.
   */
  acceptVersionLoss(path?: string): void {
    this.accepts = path ?? true;
  }

  /** True when an earlier attempt recorded a step at `path` that this run has not replayed yet. */
  has(path: string): boolean {
    return this.replayable.has(path);
  }

  /** Whether the step at `position`, or one it runs in, has a result to replay: then it never runs again. */
  hasResultFor(position: string): boolean {
    for (const path of this.replayable.keys()) {
      const places = this.keyedAt.get(path) ?? [
        path,
      ];
      for (const place of places) {
        if (place === position || isBeneath(position, place)) {
          return true;
        }
      }
    }
    return false;
  }

  /** Whether a step at `path` or beneath it has recorded anything. */
  hasBegun(path: string): boolean {
    return (
      this.entries.has(path) ||
      this.live.beneath(path).length > 0 ||
      [
        ...this.keyedAt.values(),
      ].some((places) => isAnyWithin(places, path))
    );
  }

  private noteKeyedAt(key: string, position: string): void {
    const places = this.keyedAt.get(key) ?? new Set<string>();
    places.add(position);
    this.keyedAt.set(key, places);
  }

  /** Note that the step at `path` has a lasting effect; its entry is marked so. */
  noteEffect(path: string | undefined): void {
    if (path !== undefined) {
      this.effects.add(path);
    }
  }

  /** The entries still in the ledger, as trail marks: those not yet pruned. */
  liveMarks(): StepTrailStub[] {
    return [
      ...this.entries.values(),
    ].map(stubOf);
  }

  /**
   * Throws `lease_lost` when this execution writes under a lease it no longer holds.
   * Called before a paid dispatch, so a replaced harness stops before it spends.
   */
  assertHeld(): void {
    this.held?.assert();
  }

  /**
   * `assertHeld`, after reading the lease back from storage. Called before a paid
   * dispatch, so a harness that was replaced without knowing it does not pay again.
   */
  /** Writer term when this run holds a stored session's lease. */
  get writerTerm(): number | undefined {
    return this.held?.term;
  }

  /** A cancelled turn may finish saving its baseline while it still holds the lease. */
  checkpointGuard(): StorageGuard | undefined {
    return this.held?.writeGuard?.(this.executionId, true);
  }

  ownsWriter(stored: unknown, executionId: string, path: readonly string[]): boolean {
    return (
      this.held?.owns?.(stored, {
        executionId,
        path,
      }) === true
    );
  }

  cancelSpawn(path?: readonly string[]): Promise<void> | undefined {
    return this.held?.cancel?.(path);
  }

  /** Whether this execution writes under a lease, so that it can be cut and run again. */
  get isLeased(): boolean {
    return this.held !== undefined;
  }

  async verifyHeld(): Promise<void> {
    await this.held?.verify();
  }

  /**
   * Whether another harness may have the turn. False once the turn is over and handed its
   * lease back: what is still winding down then has had no other owner.
   */
  async isLeaseLost(): Promise<boolean> {
    try {
      await this.verifyHeld();
      return false;
    } catch {
      return !(await this.held?.wasReleased?.());
    }
  }

  /** `storage` for the turn's own records: under a lease, a failure of it cuts the turn. */
  over(storage: StorageAdapter): StorageAdapter {
    return turnStorage(storage, () => (this.held ? this.executionId : undefined));
  }

  /** Save an intent before dispatch. A competing write stops the caller before it can send. */
  async writeIntent(
    storage: StorageAdapter,
    key: string,
    prior: unknown,
    intent: unknown,
    guard?: StorageGuard,
  ): Promise<void> {
    try {
      await this.verifyHeld();
      if (guard && this.held) {
        if (
          !(await storage.swapGuarded?.({
            key,
            prev: prior,
            next: intent,
            guard,
          }))
        ) {
          await this.verifyHeld();
          throw new Error('The pending write was refused by its guard.');
        }
      } else if (storage.swap) {
        if (!(await storage.swap(key, prior, intent))) {
          await this.verifyHeld();
          throw new Error('The pending record changed.');
        }
      } else {
        await storage.set(key, intent);
      }
      await this.verifyHeld();
    } catch (error) {
      throw ledgerWriteFailed(this.executionId, key, error);
    }
  }

  /**
   * Keep the result of the step that runs at each of `places` whatever the retention: the
   * path of an open graph is on record as done, so it must not run again (spec 03 § Open
   * Graphs). They take no room under `maxEntries` from other entries.
   */
  keepResultsOf(places: ReadonlyArray<string>): void {
    for (const place of places) {
      this.resultPlaces.add(place);
    }
    for (const [path, { stepId, positions }] of this.entries) {
      if (
        (
          positions ?? [
            path,
          ]
        ).some((at) => this.resultPlaceOf(at, stepId) !== undefined)
      ) {
        this.results.add(path);
      }
    }
  }

  /** How the step that gave the result kept for `place` is found again; `undefined` without one. */
  resultOf(place: string): PathResult | undefined {
    for (const path of this.results) {
      const entry = this.entries.get(path);
      const positions = entry?.positions ?? [
        path,
      ];
      if (entry && positions.some((at) => this.resultPlaceOf(at, entry.stepId) === place)) {
        return {
          kind: entry.kind,
          context: entry.contextNamespace,
          replayKey: path.startsWith(REPLAY_KEY_PREFIX)
            ? path.slice(REPLAY_KEY_PREFIX.length)
            : undefined,
        };
      }
    }
    return undefined;
  }

  /** Whether an open graph of this run has a path at `place`. */
  keepsResultOf(place: string): boolean {
    return this.resultPlaces.has(place);
  }

  /** The place whose result the step dispatched at `position` gives; `undefined` for any other record. */
  private resultPlaceOf(position: string, stepId: string): string | undefined {
    const place = placeOf(position, stepId);
    return place !== undefined && this.resultPlaces.has(place) ? place : undefined;
  }

  /** Whether what ran at `position` is part of a path of an open graph. */
  private isWithinPath(position: string): boolean {
    for (const place of this.resultPlaces) {
      if (isBeneath(position, place)) {
        return true;
      }
    }
    return false;
  }

  /** Why the last result of the step at `place` could not be stored, once; `undefined` when it was. */
  takeLostResult(place: string): Error | undefined {
    const lost = this.lostResults.get(place);
    this.lostResults.delete(place);
    return lost;
  }

  /** False once this execution writes under a lease it no longer holds. */
  get isHeld(): boolean {
    try {
      this.held?.assert();
      return true;
    } catch {
      return false;
    }
  }

  /** True when this execution has nothing recovered to replay (the common, fresh case). */
  get isEmpty(): boolean {
    return this.replayable.size === 0;
  }

  /** What retention has done so far. A snapshot — safe to hold. */
  get stats(): StepLedgerStats {
    return {
      ...this.counts,
    };
  }

  /** The commit order of a stored step. */
  sequenceOf(path: string): number | undefined {
    return this.live.get(path);
  }

  /** Entries available to replay when a turn resumes. */
  savedEntries(): Iterable<StepLedgerEntry> {
    return this.replayable.values();
  }

  /** Steers that the steps available to replay had taken. */
  appliedSteers(): Set<string> {
    return new Set(
      [
        ...this.replayable.values(),
      ].flatMap((entry) => entry.steers ?? []),
    );
  }

  /** Receipts already admitted to named histories before the restart. */
  acceptedHistory(): Iterable<
    [
      number,
      StepLedgerEntry,
    ]
  > {
    return this.history;
  }

  /**
   * The recorded entry for `path`, when a previous run completed the same step there on
   * the same input. A divergence — a different step id, kind, or input — returns
   * undefined so the step runs fresh. At a positional path it also discards every entry
   * recorded beneath it: the subtree's outputs belong to a run that no longer exists. A
   * `key:` entry discards only itself: nothing is nested under a content key.
   *
   * An entry recorded without an input hash matches on identity alone.
   */
  take(path: string, step: StepLedgerMatch, position = path): StepLedgerEntry | undefined {
    const entry = this.replayable.get(path);
    if (!entry) {
      return undefined;
    }
    if (matches(entry, step)) {
      for (const use of entry.connections ?? []) {
        this.noteConnection(position, use);
      }
      // A replayed effect is still an effect: the step above it records one too.
      if (entry.effect === true) {
        this.effects.add(position);
      }
      if (path !== position) {
        this.noteKeyedAt(path, position);
      }
      return entry;
    }
    if (path.startsWith(REPLAY_KEY_PREFIX)) {
      this.refuseEffectLoss([
        entry,
      ]);
      this.replayable.delete(path);
      return undefined;
    }
    const doomed = [
      ...this.replayable.entries(),
    ].filter(([key]) => key === path || isBeneath(key, path));
    this.refuseEffectLoss(doomed.map(([, lost]) => lost));
    for (const [key] of doomed) {
      this.replayable.delete(key);
    }
    return undefined;
  }

  /**
   * A step that no longer matches is run again, and what was recorded for it is
   * thrown away. That is safe within one flow version. Under a newer version it is
   * not safe for a step that already had a lasting effect: running it again could
   * repeat the effect, so the turn stops for the host to decide.
   *
   * @throws NoeticError `turn_stuck`.
   */
  private refuseEffectLoss(lost: ReadonlyArray<StepLedgerEntry>): void {
    const to = this.version;
    const accepted = this.accepts;
    if (accepted === true || to === undefined) {
      return;
    }
    // The host went on past one step. Any other recorded effect still stops the turn.
    const isAccepted = (entry: StepLedgerEntry): boolean =>
      typeof accepted === 'string' && (entry.path === accepted || isBeneath(entry.path, accepted));
    const effect = lost.find(
      (entry) =>
        entry.effect === true &&
        entry.version !== undefined &&
        entry.version !== to &&
        !isAccepted(entry),
    );
    if (!effect?.version) {
      return;
    }
    throw new NoeticErrorImpl({
      kind: 'turn_stuck',
      executionId: this.executionId,
      path: effect.path,
      from: effect.version,
      to,
    });
  }

  /**
   * Record a completed step, then prune what it makes dead: a resumed run replays this
   * entry without descending, so nothing recorded beneath it will be read again.
   * Without a lease this is best-effort: a failed write costs resumability, not the
   * run. Resolves whether the entry was stored.
   *
   * Within a path of an open graph, storage that refuses an entry twice has the graph hold
   * the path: its own result is for `takeLostResult`, any other entry throws a `RefusedEntry`.
   *
   * @throws NoeticError `lease_lost` when the write shows another harness took the turn.
   * @throws NoeticError `ledger_write_failed` when, under a lease, the write fails; caused by
   *   a `RefusedEntry` within a path of an open graph, with or without a lease.
   */
  async record(
    recorded: StepLedgerEntry,
    position = recorded.path,
    guard?: StorageGuard,
  ): Promise<boolean> {
    if (!this.store) {
      return false;
    }
    this.held?.assert();
    const entry = this.withSteers(
      this.withConnections(this.stamped(recorded, position), position),
      position,
    );
    const retain = this.hasUncarriedHistory(entry.path, entry);
    const place = this.resultPlaceOf(position, entry.stepId);
    if (place !== undefined) {
      this.lostResults.delete(place);
    }
    const isWithinPath = this.isWithinPath(position);
    // Without the state of a named context that a step left, its path has no result to record.
    const isKept = place !== undefined || (isWithinPath && entry.namespaceState !== undefined);
    const refusal = this.refusalOf(entry, {
      retain,
      isKept,
    });
    if (refusal && isKept) {
      return this.lose(entry, place, refusal.message);
    }
    if (refusal) {
      this.noteDrop(refusal);
      return false;
    }
    const store = (): Promise<number> =>
      this.storeNext(entry, {
        retain,
        guard,
      });
    let seq: number;
    try {
      seq = await (isWithinPath ? this.storeTwice(entry.path, store) : store());
    } catch (error) {
      if (isWithinPath && (await this.isStillHeld(entry.path))) {
        // Cutting the turn would have the step run again, its effects too, to be refused again.
        return this.lose(entry, place, error);
      }
      if (this.held) {
        throw ledgerWriteFailed(this.executionId, entry.path, error);
      }
      console.warn(
        `StepLedger: failed to record "${entry.path}":`,
        error instanceof Error ? error.message : String(error),
      );
      return false;
    }
    if (place !== undefined) {
      this.results.add(entry.path);
    }
    await this.noteStored(entry, seq, position);
    return true;
  }

  /** Go by the entry stored at `seq`, and prune what it replaces and makes dead. */
  private async noteStored(entry: StepLedgerEntry, seq: number, position: string): Promise<void> {
    const replaced = this.live.get(entry.path);
    this.live.set(entry.path, seq);
    this.entries.set(entry.path, entry);
    if (entry.effect) {
      this.effects.add(position);
    }
    if (replaced === undefined) {
      this.counts.recorded += 1;
    } else {
      await this.deleteSeq(replaced);
    }
    if (entry.path.startsWith(REPLAY_KEY_PREFIX)) {
      this.noteKeyedAt(entry.path, position);
    } else {
      await this.prune(this.live.beneath(entry.path), entry);
    }
  }

  /** `store`, once more when it fails: a path is not held for one failure that a second try gets past. */
  private async storeTwice(path: string, store: () => Promise<number>): Promise<number> {
    const first = this.seq;
    try {
      return await store();
    } catch {
      await this.isStillHeld(path);
      const seq = await store();
      // The first may have landed all the same, and nothing would delete it later.
      await this.deleteSeq(first);
      return seq;
    }
  }

  /**
   * `entry`, within a path of an open graph, could not be stored. As the result of the path at
   * `place` it is the last thing there, and is noted; anything else must not be gone on from.
   *
   * @throws NoeticError `ledger_write_failed` when `place` is `undefined`.
   */
  private lose(
    { path, stepId }: StepLedgerEntry,
    place: string | undefined,
    cause: unknown,
  ): false {
    const why = cause instanceof Error ? cause.message : String(cause);
    if (place === undefined) {
      const refused = new RefusedEntry(
        `Step '${stepId}' of the path ran, but its result could not be stored: ${why}.`,
        {
          cause,
        },
      );
      throw ledgerWriteFailed(this.executionId, path, refused);
    }
    this.lostResults.set(
      place,
      new Error(`The path ran, but its result could not be stored: ${why}.`, {
        cause,
      }),
    );
    return false;
  }

  /** Store `entry` under the next sequence number, and resolve that. */
  private async storeNext(
    entry: StepLedgerEntry,
    {
      retain,
      guard,
    }: {
      retain: boolean;
      guard?: StorageGuard;
    },
  ): Promise<number> {
    /* Reserve the sequence number BEFORE awaiting: concurrent inParallel legs record through
     * the one shared ledger, and two of them reading the same counter would write the
     * same key, silently overwriting a sibling's entry. */
    const seq = this.seq;
    this.seq = seq + 1;
    await this.held?.verify();
    if (retain) {
      await this.keepHistory(entry.path);
    }
    await this.write(seq, entry, guard);
    return seq;
  }

  /**
   * Whether this harness still holds the turn, as storage has it.
   *
   * @throws NoeticError `lease_lost` or `ledger_write_failed`.
   */
  private async isStillHeld(path: string): Promise<true> {
    try {
      await this.held?.verify();
      return true;
    } catch (error) {
      throw ledgerWriteFailed(this.executionId, path, error);
    }
  }

  /** `recorded` with who wrote it, under which version, and whether it had an effect. */
  private stamped(recorded: StepLedgerEntry, position: string): StepLedgerEntry {
    const hadEffect =
      recorded.effect === true ||
      [
        ...this.effects,
      ].some((path) => path === recorded.path || path === position || isBeneath(path, position));
    return {
      ...recorded,
      ...(recorded.path === position
        ? {}
        : {
            positions: [
              ...new Set([
                ...(this.keyedAt.get(recorded.path) ?? []),
                position,
              ]),
            ],
          }),
      ...(this.held
        ? {
            term: this.held.term,
          }
        : {}),
      ...(this.held?.holder === undefined
        ? {}
        : {
            holder: this.held.holder,
          }),
      ...(this.version === undefined
        ? {}
        : {
            version: this.version,
          }),
      ...(hadEffect
        ? {
            effect: true,
          }
        : {}),
    };
  }

  /**
   * Store `entry` at `seq`. Under a lease the sequence number is claimed: finding
   * an entry there from a higher term means this harness was replaced, and one from
   * a lower term is a replaced harness's late write, which this one overwrites.
   */
  private async write(seq: number, entry: StepLedgerEntry, guard?: StorageGuard): Promise<void> {
    const store = this.store;
    if (!store) {
      return;
    }
    const fence = this.held;
    const slot = {
      executionId: this.executionId,
      seq,
      entry,
    };
    if (guard && fence) {
      if (!(await store.claimGuarded?.(slot, guard))) {
        await fence.verify();
        throw new Error(`Guard refused ledger entry ${seq}.`);
      }
      return;
    }
    if (!fence || !store.claim || !store.replace) {
      await store.append(this.executionId, seq, entry);
      return;
    }
    const conflict = await store.claim(this.executionId, seq, entry);
    if (!conflict) {
      return;
    }
    if (conflict.term !== undefined && conflict.term >= fence.term) {
      throw fence.lose(`ledger entry ${seq} was written at term ${conflict.term}`);
    }
    if (!(await store.replace(slot, conflict))) {
      throw fence.lose(`ledger entry ${seq} changed while it was being replaced`);
    }
  }

  /**
   * Let what this run recorded beneath `path` replay, as it would for a run that resumes:
   * the steps there run again, from the start of the path.
   */
  replayWithin(path: string): void {
    const keyed = [
      ...this.keyedAt,
    ].flatMap(([key, places]) =>
      isAnyWithin(places, path)
        ? [
            key,
          ]
        : [],
    );
    for (const beneath of [
      ...this.live.beneath(path),
      ...keyed,
    ]) {
      const entry = this.entries.get(beneath);
      if (entry) {
        this.replayable.set(beneath, entry);
      }
    }
  }

  /** Drop the entry recorded at `path`, when there is one. */
  async drop(path: string): Promise<void> {
    await this.prune([
      path,
    ]);
  }

  /** Drop the entry recorded at `path` and every entry beneath it. */
  async dropWithin(path: string, coveredBy?: string): Promise<void> {
    await this.prune(
      [
        path,
        ...this.live.beneath(path),
      ],
      coveredBy === undefined ? undefined : this.entries.get(coveredBy),
    );
  }

  /**
   * Notes that the step at `path` used a connection with the given identity; the
   * entry recorded at `path` (or at any path above it) carries it.
   */
  noteConnection(path: string, use: StepLedgerConnectionUse): void {
    const notes = this.connectionNotes.get(path) ?? [];
    if (!notes.some((n) => sameUse(n, use))) {
      notes.push(use);
    }
    this.connectionNotes.set(path, notes);
  }

  /** Notes that the step at `path` took a steer; carried as {@link noteConnection}'s are. */
  noteSteer(path: string, messageId: string): void {
    const notes = this.steerNotes.get(path) ?? new Set();
    this.steerNotes.set(path, notes.add(messageId));
  }

  /** Takes back every {@link noteSteer} of a steer that is queued again. */
  forgetSteer(messageId: string): void {
    for (const notes of this.steerNotes.values()) {
      notes.delete(messageId);
    }
  }

  /** Every steer this run applied or dropped, those of replayed steps included. */
  takenSteers(): string[] {
    return [
      ...new Set(
        [
          ...this.steerNotes.values(),
        ].flatMap((ids) => [
          ...ids,
        ]),
      ),
    ];
  }

  /** Every replayable entry that used a connection, in recording order. */
  connectionUses(): StepLedgerConnectionUses[] {
    const found: StepLedgerConnectionUses[] = [];
    for (const [path, entry] of this.replayable) {
      const seq = this.live.get(path);
      if (seq === undefined || !entry.connections || entry.connections.length === 0) {
        continue;
      }
      found.push({
        seq,
        path,
        uses: entry.connections,
      });
    }
    return found.sort((a, b) => a.seq - b.seq);
  }

  /**
   * Discards every replayable entry recorded at or after sequence `seq`: the
   * connection a step there used was replaced, so it and everything after it run
   * live (spec 35 § Durability). Resolves the number discarded.
   */
  async discardFrom(seq: number): Promise<number> {
    const dead = [
      ...this.replayable.keys(),
    ].filter((path) => (this.live.get(path) ?? -1) >= seq);
    await this.prune(dead, false);
    for (const path of dead) {
      this.replayable.delete(path);
    }
    return dead.length;
  }

  /**
   * Drop every positional entry. A host calls this once a run has finished and the
   * checkpoint holds its result: every later resume starts past them, so they are dead.
   * `key:` entries stay — they are keyed by content, and a later run may ask the same.
   */
  async dropPaths(): Promise<void> {
    await this.prune(
      this.live.paths().filter((path) => !path.startsWith(REPLAY_KEY_PREFIX)),
      false,
    );
    for (const path of [
      ...this.replayable.keys(),
    ]) {
      if (!path.startsWith(REPLAY_KEY_PREFIX)) {
        this.replayable.delete(path);
      }
    }
  }

  /** `entry` carrying every connection noted at its path or beneath it. */
  private withConnections(entry: StepLedgerEntry, position: string): StepLedgerEntry {
    const uses: StepLedgerConnectionUse[] = [
      ...(entry.connections ?? []),
    ];
    for (const [path, notes] of this.connectionNotes) {
      if (path !== entry.path && path !== position && !isBeneath(path, position)) {
        continue;
      }
      for (const use of notes) {
        if (!uses.some((u) => sameUse(u, use))) {
          uses.push(use);
        }
      }
    }
    if (uses.length === 0) {
      return entry;
    }
    return {
      ...entry,
      connections: uses,
    };
  }

  /** `entry` naming every steer taken at its path or beneath it. */
  private withSteers(entry: StepLedgerEntry, position: string): StepLedgerEntry {
    const steers = [
      ...this.steerNotes,
    ].flatMap(([path, ids]) =>
      path === entry.path || path === position || isBeneath(path, position)
        ? [
            ...ids,
          ]
        : [],
    );
    return steers.length === 0
      ? entry
      : {
          ...entry,
          steers: [
            ...new Set(steers),
          ],
        };
  }

  private hasUncarriedHistory(path: string, cover?: StepLedgerEntry): boolean {
    const prior = this.entries.get(path);
    const state = prior?.namespaceState;
    if (!state || (state.owner !== undefined && cover?.kind === 'spawn')) {
      return false;
    }
    const next = cover?.namespaceState;
    if (
      !next ||
      next.owner !== state.owner ||
      Object.keys(state.layers).some((name) => !Object.hasOwn(next.layers, name))
    ) {
      return true;
    }
    const kept = new Set(
      cover?.itemNamespaces?.flatMap((row) =>
        row
          ? [
              row[1],
            ]
          : [],
      ),
    );
    return prior.itemNamespaces?.some((row) => row && !kept.has(row[1])) ?? false;
  }

  /** Retain an accepted reply at its original slot while removing its workflow result. */
  private async keepHistory(path: string): Promise<void> {
    const seq = this.live.get(path);
    const prior = this.entries.get(path);
    if (seq === undefined || !prior) {
      return;
    }
    const guard = this.held?.writeGuard?.(this.executionId);
    const entry = {
      ...prior,
      path: HISTORY_PREFIX + seq,
      output: null,
    };
    const saved =
      guard &&
      (await this.store?.claimGuarded?.(
        {
          executionId: this.executionId,
          seq,
          entry,
        },
        guard,
        path,
      ));
    if (!saved) {
      await this.verifyHeld();
      throw new NoeticErrorImpl({
        kind: 'ledger_write_failed',
        executionId: this.executionId,
        path,
        cause: new Error('The named history receipt could not be saved.'),
      });
    }
    this.replayable.delete(path);
    this.entries.delete(path);
    this.live.delete(path);
    this.entries.set(entry.path, entry);
    this.live.set(entry.path, seq);
    this.history.set(seq, entry);
  }

  private async prune(dead: ReadonlyArray<string>, cover?: StepLedgerEntry | false): Promise<void> {
    for (const path of dead) {
      const seq = this.live.get(path);
      if (seq === undefined) {
        continue;
      }
      if (cover !== false && this.hasUncarriedHistory(path, cover)) {
        await this.keepHistory(path);
        continue;
      }
      this.live.delete(path);
      this.replayable.delete(path);
      this.history.delete(seq);
      this.counts.pruned += 1;
      await this.leaveMark(path, seq);
      await this.deleteSeq(seq);
    }
  }

  /**
   * Keep the trail mark of the entry at `path` before it is deleted. Best-effort:
   * the trail is a record of what happened, not something a resume reads.
   */
  private async leaveMark(path: string, seq: number): Promise<void> {
    const entry = this.entries.get(path);
    this.entries.delete(path);
    this.keyedAt.delete(path);
    this.effects.delete(path);
    if (!entry || !this.store || !this.isHeld) {
      return;
    }
    try {
      await this.store.mark(this.executionId, seq, stubOf(entry));
    } catch (error) {
      console.warn(
        `StepLedger: failed to keep the trail mark of "${path}":`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private async deleteSeq(seq: number): Promise<void> {
    // A harness that was replaced must not delete what the new holder wrote.
    if (!this.isHeld) {
      return;
    }
    try {
      await this.store?.delete(this.executionId, seq);
    } catch (error) {
      console.warn(
        `StepLedger: failed to delete entry ${seq} of "${this.executionId}":`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  /**
   * Why this entry is not recorded, so that its step re-runs on resume: JSON cannot carry it
   * or, unless it is to be kept, it is too large or the live cap is reached.
   */
  private refusalOf(
    entry: StepLedgerEntry,
    {
      retain,
      isKept,
    }: {
      retain: boolean;
      isKept: boolean;
    },
  ): Refusal | undefined {
    if (
      !isKept &&
      (retain || !this.live.has(entry.path)) &&
      this.liveAfter(entry) >= this.retention.maxEntries
    ) {
      return {
        reason: 'droppedFull',
        message: `${this.retention.maxEntries} entries (maxEntries) are already live`,
        path: entry.path,
      };
    }
    let bytes: string;
    try {
      // `undefined` stringifies to nothing; there is no size to bound.
      bytes =
        (JSON.stringify(entry.output) ?? '') +
        (entry.items ? JSON.stringify(entry.items) : '') +
        (entry.namespaceState ? JSON.stringify(entry.namespaceState) : '') +
        (entry.itemNamespaces ? JSON.stringify(entry.itemNamespaces) : '');
    } catch {
      return {
        reason: 'droppedUnserialisable',
        message: 'its output does not survive JSON encoding',
        path: entry.path,
      };
    }
    return isKept || fitsByteCap(bytes, this.retention.maxEntryBytes)
      ? undefined
      : {
          reason: 'droppedOversize',
          message: `step data exceeds maxEntryBytes (${this.retention.maxEntryBytes})`,
          path: entry.path,
        };
  }

  /** Live entries once recording at `path` has pruned what lies beneath it. */
  private liveAfter(entry: StepLedgerEntry): number {
    const { path } = entry;
    if (this.live.size < this.retention.maxEntries) {
      return this.live.size;
    }
    const counted =
      this.live.size -
      [
        ...this.results,
      ].filter((result) => this.live.has(result) && !isBeneath(result, path)).length;
    if (path.startsWith(REPLAY_KEY_PREFIX)) {
      return counted;
    }
    return (
      counted -
      this.live.beneath(path).filter((child) => !this.hasUncarriedHistory(child, entry)).length
    );
  }

  /** Counts a drop. One warning per reason per execution — a long run would otherwise flood the log. */
  private noteDrop({ reason, message, path }: Refusal): void {
    this.counts[reason] += 1;
    if (this.counts[reason] > 1) {
      return;
    }
    console.warn(
      `StepLedger: not recording "${path}" — ${message}. The step will re-run on resume; further drops are silent.`,
    );
  }
}

/**
 * @internal
 * Causes the `ledger_write_failed` of an entry that storage refused within a path of an open
 * graph, while the turn was still this harness's: the graph holds the path, and the turn goes on.
 */
export class RefusedEntry extends Error {
  override readonly name = 'RefusedEntry';
}

/**
 * Where step `stepId`, dispatched at `path`, runs: `path` without the step's own segment.
 * `undefined` for a record beneath the step, such as a model round's, which bears its id too.
 */
function placeOf(path: string, stepId: string): string | undefined {
  const segment = `/${stepId}#`;
  const at = path.lastIndexOf(segment);
  return at >= 0 && /^\d+$/.test(path.slice(at + segment.length)) ? path.slice(0, at) : undefined;
}

function sameUse(a: StepLedgerConnectionUse, b: StepLedgerConnectionUse): boolean {
  return (
    a.name === b.name &&
    a.surface === b.surface &&
    a.instance === b.instance &&
    a.anyInstance === b.anyInstance
  );
}

function matches(entry: StepLedgerEntry, step: StepLedgerMatch): boolean {
  if (
    entry.stepId !== step.id ||
    entry.kind !== step.kind ||
    entry.contextNamespace !== step.contextNamespace
  ) {
    return false;
  }
  if (
    (entry.contextNamespace !== undefined || entry.namespaceState) &&
    (entry.namespaceState?.owner ?? entry.namespaceOwner) !== step.namespaceOwner
  ) {
    return false;
  }
  return entry.inputHash === undefined || entry.inputHash === step.inputHash;
}

/**
 * Live entries by path, with the paths also kept sorted. Everything beneath a path
 * starts with `<path>/` or `<path>[`, so in sorted order each is one contiguous run,
 * found by binary search. Scanning every live entry instead made each record cost the
 * whole live set — in deep recursion, where the live set and the paths both grow with
 * depth, that was cubic.
 */
class LiveEntries {
  private readonly seqs = new Map<string, number>();
  private readonly sorted: string[] = [];

  get size(): number {
    return this.seqs.size;
  }

  get(path: string): number | undefined {
    return this.seqs.get(path);
  }

  has(path: string): boolean {
    return this.seqs.has(path);
  }

  set(path: string, seq: number): void {
    if (!this.seqs.has(path)) {
      this.sorted.splice(lowerBound(this.sorted, path), 0, path);
    }
    this.seqs.set(path, seq);
  }

  delete(path: string): void {
    if (!this.seqs.delete(path)) {
      return;
    }
    this.sorted.splice(lowerBound(this.sorted, path), 1);
  }

  clear(): void {
    this.seqs.clear();
    this.sorted.length = 0;
  }

  paths(): string[] {
    return [
      ...this.sorted,
    ];
  }

  /** Every live path beneath `parent`. */
  beneath(parent: string): string[] {
    const found: string[] = [];
    for (const prefix of [
      `${parent}/`,
      `${parent}[`,
    ]) {
      for (let i = lowerBound(this.sorted, prefix); i < this.sorted.length; i++) {
        const path = this.sorted[i];
        if (!path?.startsWith(prefix)) {
          break;
        }
        found.push(path);
      }
    }
    return found;
  }
}

/** Index of the first element of sorted `list` not less than `value`. */
function lowerBound(list: ReadonlyArray<string>, value: string): number {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if ((list[mid] ?? '') < value) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low;
}

//#endregion
