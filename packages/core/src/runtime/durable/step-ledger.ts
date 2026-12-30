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

import { storageGetMany } from '@noetic-tools/context';
import type { PathResult, StorageAdapter, StorageGuard } from '@noetic-tools/types';
import { NoeticConfigError, NoeticErrorImpl } from '@noetic-tools/types';
import { z } from 'zod';
import { NamespaceLayersSchema } from '../../types/checkpoint';
import { fitsByteCap } from '../../util/byte-cap';
import { hashText } from '../../util/hash-text';
import { toolNameOf } from '../../util/tool-name';
import { isNoRecord } from '../stored-record';
import type { CarriedCalls } from './carried-calls';
import {
  CALL_KIND,
  CALL_SEGMENT,
  CarriedCallsSchema,
  callsOfEntries,
  callsOfEntry,
  fittingCalls,
  ROUND_KIND,
  roundPath,
} from './carried-calls';
import type { Action, ActionAbout, FoundAction, LeftAction } from './left-actions';
import { isWithin, LeftActions, pushTo, RULE, startOf } from './left-actions';
import { isBeneath, Parking, placesIn } from './parking';
import { ledgerWriteFailed, tidyUp, turnStorage } from './turn-storage';

export {
  isStorageFailure,
  ledgerWriteFailed,
  notBegun,
  notingFailures,
  tidyUp,
} from './turn-storage';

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
  deleteGuard?(executionId?: string, allowCancelled?: boolean): StorageGuard | undefined;
  cancel?(path?: readonly string[]): Promise<void> | undefined;
  /** Whether an abort was stored for `executionId`. */
  wasCancelled?(executionId: string): boolean;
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
  /**
   * The execution path with the steps that a tool's or a step's code started numbered in the order
   * it started them, when that differs: the turn of an `interrupt` finds the step by it
   * (`carriedCalls`), whatever input it gives the step.
   */
  flowPath: z.string().optional(),
  /** Of a lasting effect in what code started: which others the run had come to (`StepLedger.besideOf`). */
  beside: z.array(z.string()).optional(),
  /** The execution paths of the steps kept under this `key:` replay key. */
  positions: z.array(z.string()).optional(),
  stepId: z.string(),
  kind: z.string(),
  /** Replayed verbatim in place of re-running the step. Absent when that gave nothing: JSON has no `undefined`. */
  output: z.unknown().default(undefined),
  /**
   * Hash of the step's input when it ran (`hashStepInput`). Replay requires the new
   * dispatch's input to hash the same. Absent when the input could not be encoded.
   */
  inputHash: z.string().optional(),
  contextNamespace: z.string().optional(),
  namespaceOwner: z.string().optional(),
  /** Of one action with a lasting effect: what tells its tool or operation and arguments. */
  call: z.string().optional(),
  /** The idempotency key that call was sent with, if it is not the one that its path makes. */
  key: z.string().optional(),
  /**
   * The actions that the step is made of, by their places, but for those that keep a record of their
   * own. An earlier release did not note them, and nor is it done for more than `MAX_ACTIONS`.
   */
  actions: z
    .array(
      z.object({
        place: z.string(),
        call: z.string(),
        nth: z.number().optional(),
        key: z.string().optional(),
      }),
    )
    .optional(),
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
  /**
   * The finished tool calls of model steps beneath this one in a spawned child or a parallel
   * path: `items` has none of them, and the entries that did are pruned. No replay reads them.
   * They go to the turn of an `interrupt` that replaces this one. Left out where they do not fit.
   */
  carriedCalls: z.array(CarriedCallsSchema).optional(),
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
   * connection operation marked `once`, `effects`, or `annotations.destructiveHint: true`.
   * A turn resumed under another version stops rather than discard such an entry.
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

/** What counts toward `maxEntryBytes`, as JSON. `undefined` when JSON cannot carry it. */
function countedJsonOf(entry: StepLedgerEntry): string | undefined {
  try {
    // `undefined` stringifies to nothing; there is no size to bound.
    return (
      (JSON.stringify(entry.output) ?? '') +
      (entry.items ? JSON.stringify(entry.items) : '') +
      (entry.namespaceState ? JSON.stringify(entry.namespaceState) : '') +
      (entry.itemNamespaces ? JSON.stringify(entry.itemNamespaces) : '')
    );
  } catch {
    return undefined;
  }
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
  /** Where work had begun that has no entry: it was cut off, or waits for an answer. */
  begunAt?: ReadonlyArray<Begun>;
  /** The tool calls of model steps that had begun. */
  modelCalls?: ReadonlyArray<Action>;
  /** The operations that code sent through a connection. */
  sent?: ReadonlyArray<Action>;
  /** The keys of calls that a person said may be made once more, of paths that have not run since. */
  settled?: ReadonlyArray<string>;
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
  /** Keep a mark about an action of an earlier run, or drop it (spec 23a § Actions that no step came to). */
  noteAction?: (executionId: string, mark: string, note: object | undefined) => Promise<void>;
  /** Drop all that is noted about the actions of a run that is over. */
  clearActions?: (executionId: string) => Promise<void>;
  /** Everything recorded for an execution, plus its sequence bounds. */
  load: (executionId: string) => Promise<StepLedgerWindow>;
  /**
   * Drop an execution's ledger (paired with `CheckpointStore.clear`), or with `before` only
   * the entries at lower sequence numbers.
   */
  clear: (executionId: string, before?: number) => Promise<void>;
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

/** What follows the place of an action in the key of a mark about it, and its call. */
const LEFT = '/left:';
const CLAIMED = '/claimed:';
const OVER = '/over:';
/** A person said no when asked about it. The value of the mark is what they said. */
const DENIED = '/denied:';
/** @internal The question whether to make a call again that a failed step had made (`nameOf`). */
export const AGAIN = '/again:';
/** The host said to go on past it: a call with other arguments is another action. */
const PASSED = '/passed:';
/** It is done. The value of the mark is what it came to (`DoneSchema`), for whichever step makes the call. */
const DONE = '/done:';
const MARKS = [
  DONE,
  AGAIN,
  PASSED,
  LEFT,
  CLAIMED,
  OVER,
  DENIED,
] as const;
type Mark = (typeof MARKS)[number];

const ActionSchema = z.object({
  place: z.string(),
  call: z.string().optional(),
  nth: z.number().optional(),
});

/** What is kept of an action that code started, by its name alone, until the turn is over. */
const DoneSchema = z.object({
  /** Where the code of its tool ran, if not at the place of the action. */
  code: z.string().optional(),
  /** Absent when it gave nothing: JSON has no `undefined`. */
  output: z.unknown().default(undefined),
  /** The key that it was sent with. */
  key: z.string().optional(),
  /** A model made the call: the output is as its tool gave it to the model. */
  isOfModel: z.literal(true).optional(),
  /** The tool that was called or, of an operation, that stands for it, and the arguments as text. */
  name: z.string().optional(),
  shown: z.string().optional(),
  /**
   * A person told it when asked about this action of another step, which is no other call's from then
   * on. It is in the same record: a run that is cut off before its `CLAIMED` mark has both or neither.
   */
  about: ActionSchema.optional(),
});
type Done = z.infer<typeof DoneSchema>;

/** The model step that the round at `path` is of. */
const stepOf = (path: string): string => path.replace(/\/round#\d+$/, '');

/** Whether `path` is that of work that code started: its name has its input, or the call it is in. */
const isOfCode = (path: string): boolean => /:\w{1,13}(?::after\w+)?#\d|\/call:/.test(path);

/** @internal What an action goes by in storage. */
export const nameOf = ({ place, call = '', nth = 0 }: Action, mark: Mark = LEFT): string =>
  `${place}${mark}${call}${nth > 0 ? `.${nth}` : ''}`;
const MARK = new RegExp(`^(.*)(${MARKS.join('|')})(\\w*)(?:\\.(\\d+))?$`, 's');

/** On a `CLAIMED` mark: the step whose own the action is from then on, and its result with it. */
const ServedSchema = z.object({
  by: ActionSchema,
  /** The key that it was sent with. */
  key: z.string().optional(),
  /** The step went on with what the action had come to. */
  isDone: z.literal(true).optional(),
  isOfModel: z.literal(true).optional(),
  name: z.string().optional(),
  shown: z.string().optional(),
});
type Served = z.infer<typeof ServedSchema>;

/** Most actions that the entry of a step names (`StepLedgerEntry.actions`). */
const MAX_ACTIONS = 500;

/** @internal A person's no to a call that can be one an earlier run left (`StepLedger.deny`). */
export const DenialSchema = z.object({
  action: z.enum([
    'deny',
    'guide',
  ]),
  guidance: z.string().optional(),
});
export type Denial = z.infer<typeof DenialSchema>;

/** What tells an operation that was sent: where to, what, and the hash of its arguments. */
interface SentOperation {
  readonly connection?: string;
  readonly op?: string;
  readonly argsHash?: string;
}

/** @internal The hash that tells a call of a connection from any other, also of another connection. */
export function operationHash({ connection, op, argsHash }: SentOperation): string {
  return (
    hashStepInput({
      connection,
      op,
      argsHash,
    }) ?? ''
  );
}

/** @internal Whether what code sent holds up its calls with other arguments, until it comes to that. */
export function holdsOthers(
  sent: Pick<Action, 'place'> & {
    readonly isDone?: true;
  },
  ledger: StepLedger | undefined,
): boolean {
  return !ledger?.actions.isPassed(sent) && (RULE.holdsForFinished || !sent.isDone);
}

const BegunSchema = z.object({
  argsHash: z.string().optional(),
  place: z.string().optional(),
  /** Of a model's call: how the record of its round has it. */
  madeBy: z
    .object({
      place: z.string(),
      call: z.string(),
      nth: z.number(),
    })
    .optional(),
  /** Of such a call: where the code of its tool runs. */
  code: z.string().optional(),
  name: z.string().optional(),
  shown: z.string().optional(),
  beside: z.array(z.string()).optional(),
  /** Code sent it: its place says which call it is. */
  sent: z
    .object({
      place: z.string(),
    })
    .optional(),
});
/** What a call of a connection leaves while it has no result. */
const BegunCallSchema = z.object({
  kind: z.literal('call'),
  connection: z.string().optional(),
  key: z.string().optional(),
  op: z.string().optional(),
  argsHash: z.string().optional(),
  effect: z.literal(true),
  /** It may be made again. */
  failed: z.literal(true).optional(),
  beside: z.array(z.string()).optional(),
});

const KeySchema = z.object({
  key: z.string().optional(),
});

/** Whether `value` can be stored, and is no larger than `cap`. */
function isKeepable(value: object, cap: number): boolean {
  try {
    return fitsByteCap(JSON.stringify(value), cap);
  } catch {
    return false;
  }
}

/** Where a step or a call stopped with no result. */
interface Begun {
  readonly place: string;
  /** Of a tool's call that is a step itself: what tells its tool and arguments (`callHash`). */
  readonly call?: string;
  /** Whether the tool may have acted: one that waits for approval has not. */
  readonly mayHaveActed: boolean;
  /** The key that a connection's call was sent with. */
  readonly key?: string;
  readonly nth?: number;
  /** Set on what only says something about the action there. */
  readonly mark?: Mark;
  /** What the mark says, by its kind. */
  readonly note?: unknown;
  readonly name?: string;
  readonly shown?: string;
  readonly beside?: ReadonlyArray<string>;
}

/** What is stored under `prefix`, by the rest of its key. An intent goes when its turn starts over. */
async function begunRecords(
  storage: StorageAdapter,
  prefix: string,
): Promise<
  Array<
    [
      string,
      unknown,
    ]
  >
> {
  // What is found first must not depend on the order in which the storage lists them.
  const keys = [
    ...(await storage.list(prefix)),
  ].sort();
  const raws = await storageGetMany<unknown>(storage, keys);
  return keys
    .filter((key) => !prefix.endsWith(':intent:') || !isNoRecord(raws.get(key)))
    .map((key) => [
      key.slice(prefix.length),
      raws.get(key),
    ]);
}

/** What the record with the key `id` says about an action, if it is a mark. */
function markedBy(id: string, raw: unknown): Begun | undefined {
  const [, place, mark, call, nth = 0] = MARK.exec(id) ?? [];
  return place === undefined
    ? undefined
    : {
        place,
        call: call || undefined,
        nth: Number(nth),
        mayHaveActed: true,
        mark: MARKS.find((one) => one === mark),
        note: raw,
      };
}

/** Where the code of the tool runs that an ACP agent called: its step is at `step`, the record at `path`. */
const codeOfBridged = (step: string, path: string): string =>
  `${step}${CALL_SEGMENT}acp:${path.slice(step.length + 1)}`;

/** What the record of an ACP agent's call has of a tool that gave a result. */
const BridgedDoneSchema = z.object({
  /** Of a `durable` tool. */
  action: z
    .object({
      place: z.string(),
      call: z.string(),
      nth: z.number(),
    })
    .optional(),
  output: z.string(),
  result: z.unknown().default(undefined),
  /** What a tool that failed did is not known by its result. */
  error: z.literal(false).optional(),
});

const AllowedPathSchema = z.object({
  state: z.literal('pending'),
  about: z.string(),
});

const LivePathKeySchema = z.object({
  callId: z.string(),
  graph: z.string().optional(),
  graphNonce: z.string().optional(),
  addedRevision: z.number().optional(),
  bornTerm: z.number().optional(),
});

const CompactedGraphFenceSchema = z.object({
  graph: z.string(),
  nonce: z.string().optional(),
  compactedRevision: z.number().optional(),
  compactedTerm: z.number().optional(),
});

interface LivePathInfo {
  readonly callId: string;
  readonly graph?: string;
  readonly graphNonce?: string;
  readonly addedRevision?: number;
  readonly bornTerm: number;
}

interface CompactedGraphFence {
  readonly graph: string;
  readonly nonce?: string;
  readonly compactedRevision: number;
  readonly compactedTerm: number;
}

/** Live path metadata and calls allowed to run again, read in a single pass over `path:`. */
async function readPathWindow(
  storage: StorageAdapter,
  executionId: string,
): Promise<{
  readonly settled: string[];
  readonly livePaths: ReadonlyArray<LivePathInfo>;
}> {
  const records = await begunRecords(storage, `execution:${executionId}:path:`);
  const settled: string[] = [];
  const livePaths: LivePathInfo[] = [];
  for (const [, raw] of records) {
    const live = LivePathKeySchema.safeParse(raw).data;
    if (live) {
      livePaths.push({
        callId: live.callId,
        graph: live.graph,
        graphNonce: live.graphNonce,
        addedRevision: live.addedRevision,
        bornTerm: live.bornTerm ?? 0,
      });
    }
    const allowed = AllowedPathSchema.safeParse(raw).data;
    if (allowed) {
      settled.push(allowed.about);
    }
  }
  return {
    settled,
    livePaths,
  };
}

/** Open-graph compaction fences (`graph -> compactedTerm`) to reject zombie ledger writes on swap-only storage. */
async function compactedGraphFences(
  storage: StorageAdapter,
  executionId: string,
): Promise<CompactedGraphFence[]> {
  const prefix = `execution:${executionId}:graph:`;
  const keys = await storage.list(prefix);
  if (keys.length === 0) {
    return [];
  }
  const raws = await storageGetMany<unknown>(storage, keys);
  const fences: CompactedGraphFence[] = [];
  for (const key of keys) {
    const parsed = CompactedGraphFenceSchema.safeParse(raws.get(key));
    if (parsed.success && (parsed.data.compactedTerm ?? 0) > 0) {
      fences.push({
        graph: parsed.data.graph,
        nonce: parsed.data.nonce,
        compactedRevision: parsed.data.compactedRevision ?? 0,
        compactedTerm: parsed.data.compactedTerm ?? 0,
      });
    }
  }
  return fences;
}

function liveBornTermsFor(
  livePaths: ReadonlyArray<LivePathInfo>,
  fences: ReadonlyArray<CompactedGraphFence>,
): ReadonlyMap<string, number> {
  const fenceByGraph = new Map(
    fences.map((fence) => [
      fence.graph,
      fence,
    ]),
  );
  const liveBornTerms = new Map<string, number>();
  for (const live of livePaths) {
    const fence = live.graph !== undefined ? fenceByGraph.get(live.graph) : undefined;
    if (
      fence &&
      ((live.graphNonce !== undefined && live.graphNonce !== fence.nonce) ||
        (live.addedRevision !== undefined && live.addedRevision <= fence.compactedRevision))
    ) {
      continue;
    }
    liveBornTerms.set(live.callId, live.bornTerm);
  }
  return liveBornTerms;
}

function isFencedByCompaction({
  entryPath,
  term,
  fences,
  liveBornTerms,
}: {
  entryPath: string;
  term: number | undefined;
  fences: ReadonlyArray<CompactedGraphFence>;
  liveBornTerms: ReadonlyMap<string, number>;
}): boolean {
  if (term === undefined || fences.length === 0) {
    return false;
  }
  for (const { graph, compactedTerm } of fences) {
    const pathPrefixWithBracket = `${graph}[`;
    if (!entryPath.startsWith(pathPrefixWithBracket)) {
      continue;
    }
    const closeBracket = entryPath.indexOf(']', pathPrefixWithBracket.length);
    if (closeBracket === -1) {
      continue;
    }
    const ownerCallId = entryPath.slice(0, closeBracket + 1);
    const bornTerm = liveBornTerms.get(ownerCallId);
    if (bornTerm !== undefined) {
      if (term < bornTerm) {
        return true;
      }
      continue;
    }
    if (term < compactedTerm) {
      return true;
    }
  }
  return false;
}

/** Where steps and calls of the execution stopped with no result: each noted that before it acted or asked. */
async function begunPlaces(
  storage: StorageAdapter,
  executionId: string,
): Promise<Pick<StepLedgerWindow, 'begunAt' | 'modelCalls' | 'sent'>> {
  const begun: Begun[] = [];
  const calls: LeftAction[] = [];
  const ofCode: Action[] = [];
  for (const kind of [
    'pending',
    'intent',
    'held',
  ]) {
    for (const [id, raw] of await begunRecords(storage, `execution:${executionId}:${kind}:`)) {
      const marked = markedBy(id, raw);
      if (marked) {
        if (kind === 'intent') {
          begun.push(marked);
        }
        // Else it is the question about an action that has a record of its own, or is part of one.
        continue;
      }
      if (kind === 'pending') {
        const { data } = BegunCallSchema.safeParse(raw);
        begun.push({
          place: id,
          call: data && operationHash(data),
          name:
            data?.connection === undefined || data.op === undefined
              ? data?.op
              : toolNameOf(data.connection, data.op),
          key: data?.key,
          beside: data?.beside,
          mayHaveActed: data !== undefined && !data.failed,
        });
        continue;
      }
      const { argsHash, place, madeBy, code, name, shown, beside, sent } =
        BegunSchema.safeParse(raw).data ?? {};
      if (sent) {
        ofCode.push(sent);
        continue;
      }
      if (kind === 'intent' && place !== undefined && argsHash !== undefined) {
        calls.push({
          place,
          call: argsHash,
          ...madeBy,
          code,
        });
        continue;
      }
      begun.push({
        place: id,
        call: argsHash,
        name,
        shown,
        beside,
        mayHaveActed: kind === 'intent',
      });
      if (place !== undefined && place !== id) {
        begun.push({
          place,
          mayHaveActed: false,
        });
      }
    }
  }
  return {
    begunAt: begun.filter(({ place }) => place.startsWith('/')),
    modelCalls: calls,
    sent: ofCode,
  };
}

/** Read an execution's ledger back, skipping rows that cannot be replayed. */
async function loadLedgerWindow(
  storage: StorageAdapter,
  executionId: string,
): Promise<StepLedgerWindow> {
  const [keys, pathWindow] = await Promise.all([
    storage.list(stepLedgerPrefix(executionId)),
    readPathWindow(storage, executionId),
  ]);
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
  let fenceState:
    | {
        readonly fences: ReadonlyArray<CompactedGraphFence>;
        readonly liveBornTerms: ReadonlyMap<string, number>;
      }
    | undefined;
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
      continue;
    }
    const term = parsed.data.term;
    if (term !== undefined && term < highestTerm) {
      continue;
    }
    if (term !== undefined && parsed.data.path.includes('[')) {
      if (fenceState === undefined) {
        const fences = await compactedGraphFences(storage, executionId);
        fenceState = {
          fences,
          liveBornTerms: liveBornTermsFor(pathWindow.livePaths, fences),
        };
      }
      if (
        isFencedByCompaction({
          entryPath: parsed.data.path,
          term,
          fences: fenceState.fences,
          liveBornTerms: fenceState.liveBornTerms,
        })
      ) {
        continue;
      }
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
    ...(await begunPlaces(storage, executionId)),
    settled: pathWindow.settled,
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
    noteAction: (executionId, mark, note) => {
      const key = `execution:${executionId}:intent:${mark}`;
      return note ? storage.set(key, note) : storage.delete(key);
    },
    clearActions: async (executionId) => {
      for (const key of await storage.list(`execution:${executionId}:intent:`)) {
        await storage.delete(key);
      }
    },
    load: (executionId) => loadLedgerWindow(storage, executionId),
    clear: async (executionId, before) => {
      const keys = await storage.list(stepLedgerPrefix(executionId));
      for (const key of keys) {
        if (before === undefined || (seqFromKey(executionId, key) ?? 0) < before) {
          await storage.delete(key);
        }
      }
    },
  };
}

/** Places, and which others they are in. */
class Places {
  private readonly all = new Set<string>();
  /** How many of them are at a place or beneath it. */
  private readonly within = new Map<string, number>();

  add(path: string): void {
    if (!this.all.has(path)) {
      this.all.add(path);
      this.count(path, 1);
    }
  }

  delete(path: string): void {
    if (this.all.delete(path)) {
      this.count(path, -1);
    }
  }

  /** Remove every place at or beneath `prefix`. */
  deleteWithin(prefix: string): void {
    for (const path of [
      ...this.all,
    ]) {
      if (isWithin(path, prefix)) {
        this.delete(path);
      }
    }
  }

  has(path: string): boolean {
    return this.all.has(path);
  }

  /** Whether one of them is `path` or beneath it. */
  hasWithin(path: string): boolean {
    return (this.within.get(path) ?? 0) > 0;
  }

  private count(path: string, change: 1 | -1): void {
    for (const place of placesIn(path)) {
      const next = (this.within.get(place) ?? 0) + change;
      if (next > 0) {
        this.within.set(place, next);
      } else {
        this.within.delete(place);
      }
    }
  }
}

//#endregion

//#region Ledger

/** @internal A `continue` of the host: the decision's name, and the stop that it is about. */
export interface GoOn {
  readonly of: string;
  readonly path: string;
  /** The stop was at an action: any other call of the run is another action, too. */
  readonly isOfAction?: boolean;
}

/** @internal An action on record that can be the one a step is about to begin (`StepLedger.leftAction`). */
export interface LeftFor extends FoundAction {
  /** What it came to, when it is the step's own without a question. */
  readonly result?: {
    readonly output: unknown;
  };
  /** The step that did it goes on, and can come to it. */
  readonly isToCome?: boolean;
}

/**
 * @internal
 * The question about `left`: it goes with the action that took place, whatever step makes the call
 * and whichever ones went on with its result since. One about a
 * record that does not say what was done is for all that this can have been, as it says itself.
 */
export function questionOf(left: LeftFor): {
  callId: string;
  argsHash: string;
  request?: string;
} {
  return {
    callId: left.hasEnded
      ? nameOf(left.origin ?? left, AGAIN)
      : left.isKept
        ? left.place
        : nameOf(left),
    argsHash: left.call ?? hashStepInput(left.place) ?? left.place,
    ...(left.match === 'other' && {
      request: `An earlier run made this call at step '${left.place}'${left.shown === undefined ? '' : ` with ${left.shown}`}, and the code now makes it with other arguments. If this is another action, allow it. If it is the same one, give its result.`,
    }),
    ...(left.match === 'unknown' && {
      request: `An earlier run went through the step at ${left.place}, and its record does not say what it did. The answer counts for everything that this step may have done.`,
    }),
  };
}

/**
 * @internal
 * Whether the question about `left` is that about a call which was cut off and comes back as it was
 * made. A run that is no turn waits for the answer to that one. Any other ends it (`unheard`).
 */
export function isOfSameCall(left: LeftFor | undefined): boolean {
  return left === undefined || (left.match === 'same' && !left.hasEnded);
}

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
}

/** What a recorded step leaves for replay: the step's identity and input hash. */
export interface StepLedgerMatch {
  id: string;
  kind: string;
  inputHash: string | undefined;
  contextNamespace?: string;
  namespaceOwner?: string;
}

/** Work that code started: its `path`, and how the paths of the same begin with any input. */
export interface Namesakes {
  readonly prefix: string;
  readonly path: string;
}

/** What tells where an earlier release has a step that code starts. */
interface OlderPlaces {
  /** What the paths of the steps with its id begin with there, up to their number. */
  readonly start: string;
  /** Its number, by the order that code starts them in now. */
  readonly at: number;
  /** What tells the tool and the arguments of a step that is a tool call. */
  readonly call: string | undefined;
  readonly kind: string | undefined;
  readonly inputHash: string | undefined;
  /** Whether another step of this run is at that place. */
  readonly isTaken: (place: string) => boolean;
  /** Whether that place has the number of a step that is still to say which call it makes. */
  readonly isExpected: (place: string) => boolean;
}

/** The numbers of steps that an earlier release left, by what tells of each. */
interface NumbersBy {
  readonly byInput: ReadonlyMap<string | undefined, ReadonlyArray<number>>;
  readonly byCall: ReadonlyMap<string, ReadonlyArray<number>>;
}

/** @internal The hash that tells a tool call: its tool's name and its arguments. */
export function callHash(name: string, args: unknown): string {
  return (
    hashStepInput({
      name,
      args,
    }) ?? ''
  );
}

/**
 * @internal
 * The hashes that a record can have a model's call by. That of its round, which comes first, has the
 * name that the tool goes by on the wire and the arguments as the model wrote them; its intent has the
 * tool's own name and the arguments as the tool's schema reads them.
 */
export function modelCallHashes({
  tool,
  wireName,
  written,
  args,
}: {
  tool: string;
  wireName: string;
  written: unknown;
  args: unknown;
}): string[] {
  return [
    ...new Set([
      callHash(wireName, written),
      callHash(tool, args),
      callHash(tool, written),
    ]),
  ];
}

const FunctionCallsSchema = z.array(
  z
    .object({
      type: z.literal('function_call'),
      name: z.string(),
      callId: z.string().optional(),
      arguments: z.string().transform((text, issues): unknown => {
        try {
          return JSON.parse(text);
        } catch {
          issues.addIssue('not JSON');
          return z.NEVER;
        }
      }),
    })
    .or(z.unknown().transform(() => undefined)),
);
const WithItemsSchema = z.object({
  items: FunctionCallsSchema,
});

/** The tool calls that a model made in the step or the round of `entry`. */
function functionCallsOf({ items, output }: StepLedgerEntry): Array<{
  callId?: string;
  call: string;
  /** Which one of those that are equal. */
  nth: number;
}> {
  const counts = new Map<string, number>();
  return [
    ...(FunctionCallsSchema.safeParse(items).data ?? []),
    ...(WithItemsSchema.safeParse(output).data?.items ?? []),
  ].flatMap((made) => {
    if (!made) {
      return [];
    }
    const call = callHash(made.name, made.arguments);
    const nth = counts.get(call) ?? 0;
    counts.set(call, nth + 1);
    return [
      {
        callId: made.callId,
        call,
        nth,
      },
    ];
  });
}

/**
 * Which of the `namesakes` the work at `path`, or what it is part of, is. None, when the id of its
 * step only begins with theirs.
 */
const namesakeAt = (path: string, namesakes: string): string | undefined => {
  const own = /^\w+#\d+(?=[/[]|$)/.exec(path.slice(namesakes.length))?.[0];
  return own === undefined ? undefined : namesakes + own;
};

/** A path, short: records name many. */
const markOf = (path: string): string => hashStepInput(path) ?? path;

const besideIn = (beside: string[]): Pick<StepLedgerEntry, 'beside'> =>
  beside.length > 0
    ? {
        beside,
      }
    : {};

/** Whether the run that left `entry` had come to the work at `path` too (`StepLedger.besideOf`). */
export function isBeside(entry: Pick<StepLedgerEntry, 'beside'>, path: string): boolean {
  return entry.beside?.includes(markOf(path)) === true;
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
  /** Where this run came to work that code started, and how the paths of the same begin with any input. */
  private readonly reached = new Map<string, string>();
  /** See `unreachedOf`. */
  private readonly unreached = new Map<string, Map<string, StepLedgerEntry[]>>();
  private readonly history = new Map<number, StepLedgerEntry>();
  /** Where an earlier run left steps and calls with no result: see `begunPlaces`. */
  private begunAt: ReadonlyArray<string> = [];
  /** These places, and those that they are in. */
  private begunIn: ReadonlySet<string> = new Set();
  /** The hash of the tool call that began at a place, for those that are a step themselves. */
  private readonly callsAt = new Map<string, string>();
  /** These places, by what their paths begin with and the call. */
  private readonly placesOf = new Map<string, string[]>();
  /** What the paths of steps begin with whose number is another step's by now (`give`). */
  private readonly movedFrom = new Set<string>();
  /** What steps had from others in earlier runs, by the call that has it, until all that is on record is known. */
  private given = new Map<
    string,
    Array<
      [
        Action,
        Served,
      ]
    >
  >();
  /** Where a person was asked about a call, by the hash that the question has of it. */
  private readonly askedAt = new Map<string, string[]>();
  /** The highest number of them, by what their paths begin with. */
  private readonly topNumbers = new Map<string, number>();
  /** What a person said no to, by the action and what they said. */
  private readonly denied = new Map<string, Denial>();
  /** What earlier runs did, and which step of this one has it. */
  readonly actions = new LeftActions();
  /** What actions of earlier runs came to, by their names (`keepDone`). */
  private readonly done = new Map<string, z.infer<typeof DoneSchema>>();
  /** The same of what this run did in paths of open graphs, for one that is let run again. */
  private readonly doneHere = new Map<
    string,
    [
      Action,
      Done,
    ]
  >();
  /** The run is a turn on record: a host can settle it by a decision once it is stuck. */
  isOfTurn = false;
  /** The same, also of the first run of a turn. */
  isOnRecord = false;
  private isRetired = false;
  /** The stops that the host decided to go on past: each counts for one run. */
  private decisions: ReadonlyArray<GoOn> = [];
  /** Whether this run is the one for any of them: known once what it goes past is on record. */
  private pastAll: Promise<boolean> | undefined;
  /** The operations that code of earlier runs sent. Which are left is known where they are sent from. */
  private sent: ReadonlyArray<Action> = [];
  /** See `numbersFrom`. */
  private readonly numbers = new Map<string, ReadonlyArray<number>>();
  /** The numbers that this run gave out: an earlier one can have had another step there. */
  private readonly newPlaces = new Set<string>();
  /** The numbered places where steps of this run go on. */
  private readonly olderPlaces = new Set<string>();
  /** What an earlier release left under the numbers that follow a start: see `numbersOf`. */
  private readonly numbersBy = new Map<string, NumbersBy>();
  /** Sequence number holding each live entry, recovered or recorded, by path. */
  private readonly live = new LiveEntries();
  /** Connections used at each path this run, attached to the entry recorded there or above. */
  private readonly connectionNotes = new Map<string, StepLedgerConnectionUse[]>();
  /** Steers taken at each path this run, attached likewise. */
  private readonly steerNotes = new Map<string, Set<string>>();
  /** Finished calls of the turn that this one replaced, by the path of the model step. */
  private carried: ReadonlyArray<CarriedCalls> = [];
  /** The calls that this run is known not to have started, by their place beneath the model step. */
  readonly notRun = new Set<string>();
  /** Those of `carried` that a step went on from, by its path. */
  private readonly takenCalls = new Map<string, CarriedCalls>();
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
  private accepts: true | ReadonlyArray<string> = [];
  /** Paths noted as having a lasting effect, until the entry there records. */
  private readonly effects = new Places();
  /** What tells the calls of connections among them, by path. */
  private readonly calls = new Map<string, Pick<StepLedgerEntry, 'call' | 'key'>>();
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
  /** Whether storage can have notes about the actions of a run (`StepLedgerStore.clearActions`). */
  private hasNotes = false;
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
    this.hasNotes = true;
    this.reached.clear();
    this.unreached.clear();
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
    this.begunAt = (recovered.begunAt ?? []).flatMap(({ place, mark }) =>
      mark === undefined
        ? [
            place,
          ]
        : [],
    );
    this.begunIn = new Set(this.begunAt.flatMap(placesIn));
    this.callsAt.clear();
    this.placesOf.clear();
    this.askedAt.clear();
    this.topNumbers.clear();
    this.movedFrom.clear();
    this.given.clear();
    this.denied.clear();
    this.numbers.clear();
    this.numbersBy.clear();
    this.olderPlaces.clear();
    this.actions.clear();
    this.adoptActions(recovered);
    this.seq = Math.max(this.seq, recovered.nextSeq);
  }

  /** Notes that the step at `place` makes `call`: no step that makes another one has its number. */
  private noteCallAt(place: string, call: string): void {
    if (this.callsAt.get(place) === call) {
      return;
    }
    this.callsAt.set(place, call);
    const start = startOf(place);
    if (start === place) {
      return;
    }
    pushTo(this.placesOf, `${start} ${call}`, place);
    const number = Number(place.slice(start.length));
    this.topNumbers.set(start, Math.max(this.topNumbers.get(start) ?? 0, number));
  }

  /**
   * The step `stepId` makes `call`, which a question to a person about it has as `asked`, by the name of
   * its tool. Where one waits, that is the call.
   */
  knowAs(
    stepId: string,
    {
      asked,
      call,
    }: {
      asked: string;
      call: string;
    },
  ): void {
    for (const place of this.askedAt.get(asked) ?? []) {
      if (place.includes(`/${stepId}`)) {
        this.noteCallAt(place, call);
      }
    }
  }

  /** Whether the step at `path` makes a call that is known. */
  hasCallAt(path: string): boolean {
    return this.callsAt.has(path);
  }

  /** What an earlier run noted about `action`. */
  private adoptMark(mark: Mark, action: LeftAction, note: unknown): void {
    const notes: Partial<Record<Mark, () => void>> = {
      [CLAIMED]: () => {
        this.actions.claim(action);
        const { data } = ServedSchema.safeParse(note);
        if (data) {
          this.actions.serve(action, data.by.place);
          if (data.isDone) {
            pushTo(this.given, nameOf(data.by), [
              action,
              data,
            ]);
          }
        }
      },
      [PASSED]: () => this.actions.pass(action),
      [OVER]: () => {
        this.actions.noteOver(action);
        this.actions.noteKey({
          ...action,
          key: KeySchema.safeParse(note).data?.key,
        });
      },
      [LEFT]: () =>
        this.actions.add({
          ...action,
          key: KeySchema.safeParse(note).data?.key,
          isLoose: true,
        }),
      [DENIED]: () => {
        const { data } = DenialSchema.safeParse(note);
        if (data) {
          this.denied.set(nameOf(action), data);
        }
      },
      [DONE]: () => {
        const { data } = DoneSchema.safeParse(note);
        if (data) {
          this.adoptDone(action, data);
        }
        if (data?.about) {
          this.actions.claim(data.about);
          this.actions.serve(data.about, action.place);
        }
      },
    };
    notes[mark]?.();
  }

  private adoptDone(action: LeftAction, done: Done): void {
    if (action.call !== undefined) {
      this.noteCallAt(action.place, action.call);
    }
    this.actions.noteFinished(action);
    this.done.set(nameOf(action), done);
    this.actions.add({
      ...action,
      key: done.key,
      name: done.name,
      shown: done.shown,
      code: done.code ?? this.actions.codeAt(action, done.isOfModel),
    });
  }

  private adoptActions({
    entries,
    begunAt = [],
    modelCalls = [],
    sent = [],
    settled = [],
  }: StepLedgerWindow): void {
    this.sent = sent;
    for (const {
      place,
      call,
      nth,
      mayHaveActed,
      mark,
      note,
      name,
      key,
      shown,
      beside,
    } of begunAt) {
      const action = {
        place,
        call,
        nth,
        isEarlier: true,
      } as const;
      if (mark !== undefined) {
        this.adoptMark(mark, action, note);
        continue;
      }
      if (call !== undefined) {
        this.noteCallAt(place, call);
      }
      if (mayHaveActed) {
        this.actions.add({
          ...action,
          isKept: true,
          name,
          key,
          shown,
          beside,
        });
      } else if (call !== undefined) {
        this.actions.add({
          ...action,
          isWaiting: true,
        });
        pushTo(this.askedAt, call, place);
      }
    }
    for (const entry of entries.values()) {
      if (entry.call !== undefined) {
        this.noteCallAt(entry.path, entry.call);
      }
      this.addActionsOf(entry);
      this.adoptBridged(entry);
    }
    for (const action of modelCalls) {
      // The record of its round has it too, once there is one. An earlier release did not note which of
      // the equal calls it is, or the round: any of them stands for it there.
      const isNumbered = action.nth !== undefined;
      const ofPlace = isNumbered ? [] : this.actions.leftWithin(action.place);
      if (!ofPlace.some(({ call, isLoose }) => call === action.call && !isLoose)) {
        this.actions.add({
          ...action,
          isEarlier: true,
        });
      }
    }
    for (const action of settled.flatMap((key) => this.actions.sentWith(key))) {
      this.actions.claim(action);
    }
    this.adoptGiven();
  }

  /**
   * The call of an ACP agent in `entry`. Its record is the only one there is of a call whose mark could
   * not be written (`keepDone`): the intent goes once that is there.
   */
  private adoptBridged({ kind, path, output }: StepLedgerEntry): void {
    const { data } = BridgedDoneSchema.safeParse(kind === 'acp-tool' ? output : undefined);
    if (!data?.action) {
      return;
    }
    const { action, output: said, result } = data;
    // The mark has it too as a rule, and it is one result.
    const done = this.done.get(nameOf(action)) ?? {
      output: {
        output: said,
        result,
      },
      isOfModel: true,
    };
    // The code of one that was given to the call ran elsewhere: `adoptGiven` knows where.
    const code = this.given.has(nameOf(action)) ? undefined : codeOfBridged(action.place, path);
    this.adoptDone(
      {
        ...action,
        isEarlier: true,
      },
      {
        code,
        ...done,
      },
    );
  }

  /**
   * What steps went on with that others had done is their own: it can have been given on since. Each is
   * adopted after the one that it was given from, so that all of them have it from the step whose code
   * ran (`noteGiven`).
   */
  private adoptGiven(): void {
    const { given } = this;
    this.given = new Map();
    const adopt = (name: string): void => {
      const from = given.get(name) ?? [];
      given.delete(name);
      for (const [action, served] of from) {
        adopt(nameOf(action));
        this.adoptFrom(action, served);
      }
    };
    for (const name of [
      ...given.keys(),
    ]) {
      adopt(name);
    }
  }

  private adoptFrom(action: Action, served: Served): void {
    const outcome = this.outcomeOf(action, served.isOfModel);
    if (outcome) {
      this.noteGiven(action, served, outcome.output);
      return;
    }
    // It was done, and nothing says any more what it came to: a person is asked.
    this.actions.add({
      ...served.by,
      key: served.key,
      code: this.actions.codeAt(action, served.isOfModel),
      isEarlier: true,
    });
  }

  /** The step that does `by` has what `action` came to, and what its code did with that. */
  private noteGiven(action: Action, { by, ...served }: Served, output: unknown): void {
    const { place, call, nth } = this.actions.originOf(action);
    this.adoptDone(
      {
        ...by,
        origin: {
          place,
          call,
          nth,
        },
        isEarlier: true,
      },
      {
        ...served,
        output,
        code: this.actions.codeAt(action, served.isOfModel),
      },
    );
  }

  /**
   * The step that does `by` goes on with what `action` of another step came to. An action is one
   * step's: if that other one is still to come, it does its own (`olderPlaceOf`). One record says so,
   * and is there first: a run that is cut off here neither loses an action nor does one twice.
   */
  private async give(action: Action, served: Served, output: unknown): Promise<void> {
    if (nameOf(action) === nameOf(served.by)) {
      this.actions.settle(action);
      return;
    }
    // Before the write: no other step finds it meanwhile.
    this.actions.claim(action);
    this.actions.serve(action, served.by.place);
    this.actions.dropCode(served.by);
    this.noteGiven(action, served, output);
    this.actions.settle(served.by);
    await this.mark(CLAIMED, action, served);
  }

  /**
   * Whether a step that goes on, and that the one at `place` is no part of, can still come to
   * `action`: it can wait for that one.
   */
  private isToCome(action: Action, place: string): boolean {
    return placesIn(action.place).some(
      (at) => this.actions.isStarted(at) && this.parking.isRunning(at) && !isWithin(place, at),
    );
  }

  /**
   * The actions that `entry` tells of: those that it names, the calls of its model, or else that its
   * step had an effect.
   */
  private addActionsOf(entry: StepLedgerEntry): void {
    this.addNamedActions(entry);
    const { path: place, kind, effect, call, inputHash, key } = entry;
    if ((entry.actions && kind !== ROUND_KIND) || !place.startsWith('/')) {
      return;
    }
    const calls = functionCallsOf(entry);
    this.addCalls(entry, calls);
    const isKnown =
      kind === ROUND_KIND ||
      kind === CALL_KIND ||
      (kind === 'callModel' && calls.length > 0) ||
      (kind === 'invokeTool' && this.callsAt.has(place));
    if (effect === true && !isKnown) {
      this.actions.add({
        place,
        call,
        key,
        inputHash,
        isSeveral: call === undefined && kind !== 'call' && kind !== 'invokeTool',
        isEarlier: true,
      });
    }
  }

  /** The actions that `entry` names, and that of a step whose record is kept under a key. */
  private addNamedActions(entry: StepLedgerEntry): void {
    const { path: place, call, inputHash, key } = entry;
    for (const action of entry.actions ?? []) {
      this.actions.noteFinished(action);
      this.noteCallAt(action.place, action.call);
      this.actions.add({
        ...action,
        isEarlier: true,
      });
    }
    this.actions.noteFinished({
      place,
      call,
    });
    if (!entry.actions && !place.startsWith('/') && call !== undefined) {
      // Kept under a key, for each step that has it.
      for (const position of entry.positions ?? []) {
        const action = {
          place: position,
          call,
          key,
          inputHash,
          isEarlier: true,
        } as const;
        this.actions.noteFinished(action);
        this.actions.add(action);
      }
    }
  }

  /** The calls of the model in `entry`. */
  private addCalls(entry: StepLedgerEntry, calls: ReturnType<typeof functionCallsOf>): void {
    const known = this.knownCallsOf(entry);
    for (const { call, nth } of calls) {
      const own = known.indexOf(call);
      if (own !== -1) {
        known.splice(own, 1);
        continue;
      }
      this.actions.add({
        place: entry.path,
        call,
        nth,
        isEarlier: true,
      });
    }
  }

  /**
   * The calls of the model in `entry` that are on record elsewhere: those that it had from an earlier
   * run, and those of its rounds that have a record of their own.
   */
  private knownCallsOf({ path, actions = [] }: StepLedgerEntry): string[] {
    const adopted = actions.filter(({ place }) => !isWithin(place, stepOf(path)));
    const ofRounds = this.actions
      .leftWithin(path)
      .filter(({ place }) => place !== path && stepOf(place) === path);
    return [
      ...adopted,
      ...ofRounds,
    ].flatMap(({ call }) => call ?? []);
  }

  /**
   * An action on record that can be the one `about` to begin, and that no step of this run has. None
   * if the action has a record of its own there, which says how far it came.
   *
   * One with other arguments can be that of a step still to come: the code can start its steps in
   * another order. So the step waits first until nothing else goes on, or for `LOOKING.movingMs`.
   *
   * No other step finds the action from then on. If it is the same call, and its result is on record,
   * that is the result of the step.
   *
   * @throws What `refuse` does, once the step is to stop.
   */
  async leftAction(
    call: Omit<ActionAbout, 'marks'>,
    refuse: () => void,
  ): Promise<LeftFor | undefined> {
    const about = {
      ...call,
      marks: placesIn(call.place)
        .filter((place) => !this.newPlaces.has(place))
        .map(markOf),
    };
    await this.goPast(about);
    const own = {
      place: about.place,
      call: about.calls[0],
      nth: about.nth,
    };
    let found = this.earlierTry(own);
    if (!found) {
      await this.untilClear(about, refuse);
      // From here to the claim or the question nothing else runs.
      found = this.actions.find(about);
    }
    if (!found) {
      return undefined;
    }
    const isToCome = this.isToCome(found, about.place);
    const result =
      found.match === 'same' && !isToCome && this.actions.isFree(found)
        ? this.outcomeOf(found, about.isOfModel)
        : undefined;
    if (result) {
      await this.goOnFrom(
        {
          ...found,
          key: found.key ?? about.keyAt?.(found.place),
        },
        own,
        result.output,
        about.isOfModel,
      );
      return {
        ...found,
        result,
      };
    }
    if (found.match === 'unknown' && found.isSeveral && this.isOfTurn) {
      this.refuseUnknown(found);
    }
    this.actions.ask(
      {
        ...found,
        code: this.actions.codeAt(found, about.isOfModel),
      },
      about,
    );
    return {
      ...found,
      isToCome,
    };
  }

  /**
   * What the step that does `own` had come to before it failed, if it had that from another step or
   * from the mark: nothing else at its place says so.
   */
  private earlierTry(own: Action): FoundAction | undefined {
    return this.done.has(nameOf(own)) ? this.actions.endedAs(own) : undefined;
  }

  /** The call `about` to begin waits for others that what is on record can be of (`leftAction`). */
  private async untilClear(about: ActionAbout, refuse: () => void): Promise<void> {
    // The very same call is the one, unless it is another step's that is still to come.
    const isDoubtful = (): boolean => {
      const one = this.actions.find(about);
      if (one?.match === 'same') {
        this.actions.want(one, about);
      }
      return (
        one !== undefined && (one.match !== 'same' || (!one.hasEnded && one.place !== about.place))
      );
    };
    const start = Date.now();
    const waits = (): Promise<void> =>
      this.parking.untilQuiet(
        about.place,
        () => {
          refuse();
          return !isDoubtful();
        },
        start,
      );
    try {
      if (isDoubtful()) {
        await waits();
      }
      const doubt = this.actions.find(about);
      if (doubt && doubt.match !== 'same' && !doubt.isInOrder) {
        // The step that has the number of that one asks first.
        await waits();
      }
    } finally {
      this.actions.unwant(about);
    }
  }

  /** The step that is to do `own` goes on with what `found` came to, which no other step has. */
  async goOnFrom(
    found: LeftAction,
    own: Action,
    output: unknown,
    isOfModel = false,
  ): Promise<void> {
    const { key, name, shown } = found;
    await this.give(
      found,
      {
        by: own,
        key,
        isDone: true,
        isOfModel: isOfModel || undefined,
        name,
        shown,
      },
      output,
    );
    // What a model called is in its rounds: the step is not one call.
    this.noteEffect(
      own.place,
      isOfModel
        ? {}
        : {
            call: own.call,
            key,
          },
    );
  }

  /**
   * The call with the id `callId` that the model step at `step` made in `round`, as the record of that
   * round has it: it is there before a tool runs.
   */
  callOfModel(
    step: string,
    {
      round,
      callId,
    }: {
      round: number | undefined;
      callId: string | undefined;
    },
  ): Required<Action> | undefined {
    const place = round === undefined ? step : roundPath(step, round);
    const entry = this.entries.get(place);
    const made = entry && functionCallsOf(entry).find((call) => call.callId === callId);
    return (
      made && {
        place,
        call: made.call,
        nth: made.nth,
      }
    );
  }

  /** What `own` came to in an earlier run, for the step that makes that very call at its place. */
  ownResultOf(own: Action):
    | {
        output: unknown;
      }
    | undefined {
    const done = this.actions.isFree(own) ? this.wholeOf(own) : undefined;
    if (done) {
      this.actions.settle(own);
      this.noteEffect(own.place, {
        call: own.call,
      });
    }
    return done;
  }

  /**
   * The ACP agent of the step at `step` goes on, and has the results of these calls of its. What their
   * tools did is no later call's.
   */
  settleBridged(step: string, answered: Iterable<StepLedgerEntry>): void {
    for (const { path, output } of answered) {
      const { data } = BridgedDoneSchema.safeParse(output);
      if (!data) {
        continue;
      }
      this.actions.noteReplayed(codeOfBridged(step, path), undefined);
      if (data.action) {
        this.actions.settle(data.action);
      }
    }
  }

  /** The step that did `action` goes on, and has its result. */
  settle(action: LeftAction): void {
    this.actions.settle(action);
  }

  /** What `action` came to, if no step elsewhere has a part of that. */
  private wholeOf(action: Action): Done | undefined {
    const done = this.done.get(nameOf(action));
    return this.actions.isInParts(this.actions.codeAt(action, done?.isOfModel)) ? undefined : done;
  }

  /** What the call of a model came to in an earlier run, for the round that has it. */
  doneOf(action: Action):
    | {
        output: unknown;
      }
    | undefined {
    const done = this.actions.hasEnded(action) ? undefined : this.wholeOf(action);
    if (done) {
      this.actions.settle(action);
    }
    return done;
  }

  /** What `action` came to, if that is on record, for a step or for a model. */
  outcomeOf(
    action: Action,
    isOfModel = false,
  ):
    | {
        output: unknown;
      }
    | undefined {
    if (this.actions.isInParts(this.actions.codeAt(action, isOfModel))) {
      return undefined;
    }
    const done = this.done.get(nameOf(action));
    if (done && (done.isOfModel ?? false) === isOfModel) {
      return done;
    }
    const entry = isOfModel ? undefined : this.entryFor(action);
    return entry?.call === action.call ? entry : undefined;
  }

  /**
   * `action` is done, and came to `output`. That is kept until the turn is over: the record of its step
   * goes with the one above it, and code that comes back in another way still finds what it came to.
   */
  async keepDone(action: Action & Omit<Done, 'output'>, output: unknown): Promise<void> {
    if (!isOfCode(action.place) || this.isRetired) {
      return;
    }
    const { key, isOfModel, name, shown, code, about } = action;
    const done = {
      output,
      key,
      isOfModel,
      name,
      shown,
      code,
      about: this.takenBy(action, about),
    };
    if (!isKeepable(done, this.retention.maxEntryBytes)) {
      return;
    }
    // Without it, a person is asked: the action itself is on record.
    await this.mark(DONE, action, done).then(
      () => {
        this.actions.noteFinished(action);
        if (this.isWithinPath(action.place)) {
          this.doneHere.set(nameOf(action), [
            action,
            done,
          ]);
        }
      },
      () => undefined,
    );
  }

  /** `about`, if it is another step's and `claim` gives it to the one that does `own` for good. */
  private takenBy(own: Action, about: Action | undefined): Action | undefined {
    return about && nameOf(about) !== nameOf(own) && !this.actions.hasEnded(about)
      ? ActionSchema.parse(about)
      : undefined;
  }

  /** The record of the step that did `action`, which is under a key if the step has one. */
  private entryFor({ place, call }: Action): StepLedgerEntry | undefined {
    return (
      this.entries.get(place) ??
      [
        ...this.entries.values(),
      ].find((entry) => entry.call === call && entry.positions?.includes(place))
    );
  }

  /** Whether this run goes past `action`, for a call with other arguments: see `goPast`. */
  async isGonePast(action: Action): Promise<boolean> {
    if (!this.actions.isPassed(action) && (await this.isPastAll())) {
      await this.pass(action);
    }
    return this.actions.isPassed(action);
  }

  /** No call with other arguments is held up by `action` from here on, nor in a later run. */
  async pass(action: Action): Promise<void> {
    this.actions.pass(action);
    await this.mark(PASSED, action);
  }

  /**
   * After a `continue`, no call with other arguments is held up by what is left by then: one decision
   * counts for all of the resume that follows. What that run does itself is a later one's to ask about.
   */
  private async goPast(about: ActionAbout): Promise<void> {
    if (!(await this.isPastAll())) {
      return;
    }
    for (
      let found = this.actions.find(about);
      found !== undefined && found.match !== 'same';
      found = this.actions.find(about)
    ) {
      await this.pass(found);
    }
  }

  /**
   * The step at the place of `left` did what its record does not say, and that can be several calls:
   * an answer about one of them would say nothing about the others.
   *
   * @throws NoeticError `turn_stuck`.
   */
  private refuseUnknown({ place }: LeftAction): never {
    this.refuseAt(
      place,
      `step '${place}' is on record without the calls that it made: an earlier release left it, or it made more than ${MAX_ACTIONS}. No step came back to it, and the code now makes a call that can be one of those. If all that follows may be done, also what was done before, send the decision 'continue'`,
    );
  }

  /**
   * Whether this run follows a `continue` for a stop at an action, which no run has used. What code of
   * earlier runs sent is gone past at once. One for another stop is about what was done where that was,
   * and no more. All who ask wait until that is on record, and the decision as used: nothing is sent
   * before.
   */
  isPastAll(): Promise<boolean> {
    this.pastAll ??= this.useDecisions();
    return this.pastAll;
  }

  private async useDecisions(): Promise<boolean> {
    const nameOfDecision = ({ of, path }: GoOn): Action => ({
      place: path,
      call: hashStepInput(of),
    });
    const unused = this.decisions.filter(
      (decision) => !this.actions.isPassed(nameOfDecision(decision)),
    );
    const isOfAction = unused.some((decision) => decision.isOfAction);
    const passed = [
      ...(isOfAction ? this.sent.filter((action) => !this.actions.isPassed(action)) : []),
      ...this.actions.earlierWithin(unused.map(({ path }) => path)),
      // Last: a run that is cut off here leaves the decision for the next one.
      ...unused.map(nameOfDecision),
    ];
    for (const action of passed) {
      await this.mark(PASSED, action);
      this.actions.pass(action);
    }
    return isOfAction;
  }

  /**
   * The turn cannot go on with a call of `op` that does not come back as `left` was made. If it is
   * another one, nobody can say whether it was meant to be that. If it is the same one in steps with
   * other input, the question about it would come anew in every run.
   *
   * @throws NoeticError `turn_stuck`, whose way out is that of `refuseEffectLoss`.
   */
  refuseOther(
    left: LeftAction,
    {
      op,
      isSame,
    }: {
      op: string;
      isSame?: boolean;
    },
  ): never {
    const made =
      left.shown === undefined
        ? `a call${left.name === undefined ? '' : ` of '${op}'`}`
        : `${op}(${left.shown})`;
    this.refuseAt(
      left.place,
      `an earlier run made ${made} at step '${left.place}'. No step came back to it, and the code now makes the call ${isSame ? 'in steps with other input' : 'with other arguments'}. Make values that change, such as a time or a new id, in a recorded step before the call, and read a list whose items can change in one too. If this is another action, send the decision 'continue'`,
    );
  }

  /** @throws NoeticError `turn_stuck` about what was done at `place`: a `continue` goes past that. */
  refuseAt(place: string, reason: string): never {
    throw this.stuckAt(place, reason);
  }

  private stuckAt(place: string, reason: string): NoeticErrorImpl {
    return new NoeticErrorImpl({
      kind: 'turn_stuck',
      executionId: this.executionId,
      path: place,
      from: this.entries.get(place)?.version ?? this.version ?? 'an earlier run',
      to: this.version ?? 'this run',
      reason,
    });
  }

  /** What a run that is no turn ends with when nobody hears its question about `left`, a call of `op`. */
  unheard(left: LeftAction, op: string, howToSettle: string): NoeticErrorImpl {
    this.actions.unask(left);
    const made = left.shown === undefined ? `a call of '${op}'` : `${op}(${left.shown})`;
    return this.stuckAt(
      left.place,
      `${made} was made before at step '${left.place}', and nobody can tell whether this one is the same. It was not made. ${howToSettle}`,
    );
  }

  /**
   * A person said what became of `action`, for the step that does `own`: of all that was done there,
   * when its record does not say which call that was. If it `isOwn`, no other step goes on with it.
   */
  async claim(
    action: Action,
    own: Action,
    {
      isOwn,
    }: {
      isOwn: boolean;
    },
  ): Promise<void> {
    if (nameOf(action) === nameOf(own)) {
      // The record there is of what the step does now.
      return;
    }
    this.actions.claim(action);
    // A step that failed since had it, and has it again when the code starts over.
    if (!isOwn || this.actions.hasEnded(action)) {
      await this.mark(CLAIMED, action);
      return;
    }
    this.actions.serve(action, own.place);
    await this.mark(CLAIMED, action, {
      by: {
        place: own.place,
        call: own.call,
        nth: own.nth,
      },
    } satisfies Served);
  }

  /** The step that claimed `action` did not go on with it: any other can. */
  async unclaim(action: Action): Promise<void> {
    this.actions.unclaim(action);
    await this.unmark(CLAIMED, action);
  }

  /** A person said that the call sent with `key` may be made once more, by whichever step comes to it. */
  async settleSent(key: string): Promise<void> {
    for (const action of this.actions.sentWith(key)) {
      this.actions.claim(action);
      await this.mark(CLAIMED, action);
    }
  }

  /** A person said no to a call that can be `action`. A later run does not ask again. */
  async deny(action: Action, denial: Denial): Promise<void> {
    const origin = this.actions.originOf(action);
    this.denied.set(nameOf(origin), denial);
    this.actions.unask(action);
    await this.mark(DENIED, origin, denial);
  }

  denialOf(action: Action): Denial | undefined {
    return this.denied.get(nameOf(this.actions.originOf(action)));
  }

  /** `action` began and failed, and nothing is left of it but its key. It may be tried again at its place. */
  async giveUp(action: Pick<LeftAction, 'place' | 'call' | 'nth' | 'key'>): Promise<void> {
    this.actions.forget(action);
    this.callsAt.delete(action.place);
    await this.mark(OVER, action, {
      key: action.key,
    });
  }

  /**
   * `action` begins, or a person told what it came to. What another step did at its place stays on
   * record.
   */
  async begin({
    isAnswered,
    ...action
  }: LeftAction & {
    isAnswered?: boolean;
  }): Promise<void> {
    this.hasNotes = true;
    if (action.call !== undefined) {
      this.noteCallAt(action.place, action.call);
    }
    if (this.restored) {
      const at = this.actions.leftWithin(action.place);
      await this.leave(
        at.filter(({ place, call }) => place === action.place && call !== action.call),
      );
    }
    const wasClaimed = this.actions.begin(action);
    if (isAnswered) {
      // Before another step can find what its code did.
      this.actions.settle(action);
    }
    if (wasClaimed) {
      // What is on record there from now on is what this step does.
      await this.unmark(CLAIMED, action);
    }
  }

  /** What no step has claimed stays on record, whoever ends at a place above it. */
  private async leave(actions: ReadonlyArray<LeftAction>): Promise<void> {
    for (const action of actions) {
      if (!action.isLoose) {
        await this.mark(LEFT, action, {
          key: action.key,
        });
        this.actions.add({
          ...action,
          isLoose: true,
        });
      }
    }
  }

  private mark(kind: Mark, action: Action, note: object = {}): Promise<void> {
    return this.writeMark(kind, action, note);
  }

  /** Takes the mark away again. */
  private unmark(kind: Mark, action: Action): Promise<void> {
    return this.writeMark(kind, action, undefined);
  }

  private async writeMark(kind: Mark, action: Action, note: object | undefined): Promise<void> {
    try {
      await this.store?.noteAction?.(this.executionId, nameOf(action, kind), note);
    } catch (error) {
      throw ledgerWriteFailed(this.executionId, action.place, error);
    }
  }

  /** A recovered run may have pending intents even when its ledger is empty. */
  get mayHavePending(): boolean {
    return this.restored;
  }

  /**
   * Write under `fence` from here on: entries carry its term, a sequence number is
   * claimed rather than set, and a write that fails stops the turn instead of being
   * ignored (spec 23 § One writer per turn, § Fail-stop).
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
  acceptVersionLoss(paths?: ReadonlyArray<string>): void {
    this.accepts = paths ?? true;
  }

  private isAccepted({ path }: StepLedgerEntry): boolean {
    return this.accepts === true || this.accepts.some((accepted) => isWithin(path, accepted));
  }

  /** The host looked at each of these stops, and said to go on. */
  goOnPast(decisions: ReadonlyArray<GoOn>): void {
    this.decisions = decisions;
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

  /**
   * Where an earlier release has the step that code starts at `path` now, if that is where it goes on:
   * that numbered them all in the order they were started in, from `start` on. Started in that order
   * again, the step is the one with its own number `at`, unless the record there is of other input or
   * of another call. Of other work that was cut off nothing says what it was given.
   *
   * Else the order is another one, and the step can have any number. If nothing is at `at`, a result
   * with a higher one can be that of an equal step still to come.
   *
   * Of this release, equal steps have the same path but for its number, and only the call tells them
   * apart: one whose number has another call on record goes where its own is, or to a new number. So
   * does one if what was done there is another step's by now (`give`): it would give out again what
   * was done once.
   */
  olderPlaceOf(path: string, older: OlderPlaces): string | undefined {
    const { call } = older;
    const isFree = (place: string): boolean =>
      !older.isTaken(place) && !this.actions.isServedFrom(place);
    const isOwn = this.isOwnNumber(path, call) && isFree(path);
    if (isOwn && this.entries.has(path)) {
      return undefined;
    }
    const start = startOf(path);
    const equal = isOwn
      ? undefined
      : this.placesOf
          .get(`${start} ${call}`)
          ?.find((place) => this.isCallAt(place, call) && isFree(place));
    if (equal !== undefined) {
      return equal;
    }
    const found = this.hasOlder(older.start) ? this.findOlder(path, older) : undefined;
    if (found !== undefined) {
      this.olderPlaces.add(found);
      return found;
    }
    if (isOwn) {
      return undefined;
    }
    const numbers = this.numbersFrom(start);
    if (this.actions.isServedFrom(path)) {
      this.movedFrom.add(start);
    }
    // Those that are the same take the place of one that moved.
    const other =
      this.movedFrom.has(start) &&
      numbers
        .map((number) => `${start}${number}`)
        .find((place) => isFree(place) && this.isOwnNumber(place, call));
    if (other) {
      return other;
    }
    let next = Math.max(this.topNumbers.get(start) ?? -1, numbers.at(-1) ?? -1) + 1;
    while (!isFree(`${start}${next}`)) {
      next += 1;
    }
    this.newPlaces.add(`${start}${next}`);
    return `${start}${next}`;
  }

  /** Whether a step that makes `call` can have the number of `path`: no other call has it. */
  private isOwnNumber(path: string, call: string | undefined): boolean {
    return call === undefined
      ? !this.actions.hasEndedAt(path)
      : !this.callsAt.has(path) || this.isCallAt(path, call);
  }

  /**
   * Where the result is of a step that code starts at `path` once others there, with the same id and
   * input, failed after they had acted.
   */
  laterPlaceOf(path: string): string | undefined {
    const place = this.laterPlace(path);
    return place !== undefined && this.entries.has(place) ? place : undefined;
  }

  private laterPlace(path: string): string | undefined {
    const tries = this.actions.triesOf(path);
    return tries ? path.replace(/(#\d+)$/, `:after${tries}$1`) : undefined;
  }

  /**
   * Where the result of the step at `path` goes: a run that comes back does what failed there first.
   * One that is an action itself (`isAction`) is found by its call.
   */
  resultPlace(path: string, isAction: boolean): string {
    const isLater = !isAction && this.actions.hasFailedAt(path);
    return (isLater && this.laterPlace(path)) || path;
  }

  private findOlder(path: string, older: OlderPlaces): string | undefined {
    const { start, at, call } = older;
    const isCutHere = this.isCutAt(path);
    const isOwn = (place: string): boolean =>
      !(isCutHere && !this.entries.has(place)) && this.isPlaceOf(place, older);
    const same = `${start}${at}`;
    if (isOwn(same)) {
      return same;
    }
    const isCallKnown = call !== undefined && this.callsAt.has(same);
    const isUnknown = !this.recordOf(same) && !isCallKnown && this.isCutAt(same);
    const isOther = !isUnknown && (this.entries.has(same) || this.isCutAt(same));
    const places = this.numbersOf(older)
      .filter((number) => number < at || isOther || this.isCallAt(`${start}${number}`, call))
      .map((number) => `${start}${number}`)
      .filter(isOwn);
    // Of a result it is known what the step was given.
    const result = places.find((place) => this.entries.has(place));
    if (result === undefined && isUnknown && !isCutHere) {
      return same;
    }
    return result ?? places[0];
  }

  private isCallAt(place: string, call: string | undefined): boolean {
    return call !== undefined && this.callsAt.get(place) === call;
  }

  /** Whether what is on record at `place` can be of the step that `older` tells of. */
  private isPlaceOf(
    place: string,
    { inputHash, call, kind, isTaken, isExpected }: OlderPlaces,
  ): boolean {
    if (isTaken(place) || this.actions.isServedFrom(place)) {
      return false;
    }
    const record = this.recordOf(place);
    const isOtherCall = call !== undefined && this.callsAt.has(place);
    if (!this.isCallAt(place, call) && (!record || isOtherCall || isExpected(place))) {
      return false;
    }
    if (!record) {
      return true;
    }
    const isKind = record.kind === kind || (record.kind === ROUND_KIND && kind === 'callModel');
    return isKind && record.inputHash === inputHash;
  }

  /** What has the input of the step at `place`: its result, or the first round of a model step. */
  private recordOf(place: string): StepLedgerEntry | undefined {
    return this.entries.get(place) ?? this.entries.get(roundPath(place, 0));
  }

  /** Whether an earlier release left steps whose paths begin with `start` and have their number next. */
  hasOlder(start: string): boolean {
    return this.restored && this.numbersFrom(start).length > 0;
  }

  /** The numbers of those steps, in order, as the run found them. */
  private numbersFrom(start: string): ReadonlyArray<number> {
    const known = this.numbers.get(start);
    if (known) {
      return known;
    }
    const found = new Set<number>();
    for (const place of [
      ...this.live.startingWith(start),
      ...this.begunAt.filter((begun) => begun.startsWith(start)),
    ]) {
      const [digits] = /^\d+(?=[/[]|$)/.exec(place.slice(start.length)) ?? [];
      if (digits !== undefined) {
        found.add(Number(digits));
      }
    }
    const numbers = [
      ...found,
    ].sort((a, b) => a - b);
    this.numbers.set(start, numbers);
    return numbers;
  }

  /**
   * Those of the numbers whose record has the input of the step that `older` tells of, or its call:
   * it can have no other.
   */
  private numbersOf({ start, inputHash, call }: OlderPlaces): ReadonlyArray<number> {
    const { byInput, byCall } = this.numbersByOf(start);
    const found = new Set([
      ...(byInput.get(inputHash) ?? []),
      ...((call !== undefined && byCall.get(call)) || []),
    ]);
    return [
      ...found,
    ].sort((a, b) => a - b);
  }

  private numbersByOf(start: string): NumbersBy {
    const known = this.numbersBy.get(start);
    if (known) {
      return known;
    }
    const byInput = new Map<string | undefined, number[]>();
    const byCall = new Map<string, number[]>();
    for (const number of this.numbersFrom(start)) {
      const place = `${start}${number}`;
      const record = this.recordOf(place);
      const call = this.callsAt.get(place);
      if (record) {
        pushTo(byInput, record.inputHash, number);
      }
      if (call !== undefined) {
        pushTo(byCall, call, number);
      }
    }
    const found = {
      byInput,
      byCall,
    };
    this.numbersBy.set(start, found);
    return found;
  }

  /**
   * The rounds of a model step are about to go, as the step there now is another one: with them goes
   * what says that their tools ran, and no question about those could be asked later.
   *
   * @throws NoeticError `turn_stuck`.
   */
  private refuseCallLoss(lost: ReadonlyArray<StepLedgerEntry>): void {
    const round = lost.find(
      (entry) =>
        entry.kind === ROUND_KIND &&
        entry.effect === true &&
        placesIn(entry.path).some((place) => this.olderPlaces.has(place)) &&
        !this.isAccepted(entry),
    );
    if (round) {
      throw new NoeticErrorImpl({
        kind: 'turn_stuck',
        executionId: this.executionId,
        path: round.path,
        from: round.version ?? 'an earlier release',
        to: this.version ?? 'this release',
      });
    }
  }

  /** Whether the step at `path`, which has no result, left anything. */
  private isCutAt(path: string): boolean {
    return this.begunIn.has(path) || this.hasBegun(path);
  }

  /** Whether the work at `place` is over: a step or a call that it was part of has its result on record. */
  isOver(place: string): boolean {
    for (let end = place.length; end > 0; end -= 1) {
      const isEnd = end === place.length || place[end] === '/' || place[end] === '[';
      const entry = isEnd ? this.entries.get(place.slice(0, end)) : undefined;
      if (entry && !isCutRound(entry)) {
        return true;
      }
    }
    return false;
  }

  private noteKeyedAt(key: string, position: string): void {
    const places = this.keyedAt.get(key) ?? new Set<string>();
    places.add(position);
    this.keyedAt.set(key, places);
  }

  /** Note that the step at `path` has a lasting effect, and by which `call`; its entry is marked so. */
  noteEffect(path: string | undefined, call: Pick<StepLedgerEntry, 'call' | 'key'> = {}): void {
    if (path !== undefined) {
      this.effects.add(path);
      this.calls.set(path, call);
    }
  }

  /** The entries still in the ledger, as trail marks: those not yet pruned. */
  liveMarks(): StepTrailStub[] {
    return [
      ...this.entries.values(),
    ].map(stubOf);
  }

  /** @throws NoeticError What tells that this run writes no more: nothing that must be on record may start. */
  assertHeld(): void {
    if (this.isRetired) {
      throw new NoeticErrorImpl({
        kind: 'cancelled',
        reason: 'another run goes on with the turn',
      });
    }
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

  deleteGuard(): StorageGuard | undefined {
    return this.held?.deleteGuard?.(this.executionId, true) ?? this.checkpointGuard();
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
    try {
      await this.held?.verify();
    } catch (error) {
      // Storage that cannot say has not failed the step at hand.
      throw ledgerWriteFailed(this.executionId, 'lease', error);
    }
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
  isWithinPath(position: string): boolean {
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

  /** The run on this is over, and another may go on: what is left of it writes nothing any more. */
  retire(): void {
    this.isRetired = true;
  }

  /** False once this execution writes under a lease it no longer holds, or another run goes on with it. */
  get isHeld(): boolean {
    if (this.isRetired) {
      return false;
    }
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
    if (!entry || (entry.effect === true && this.actions.hasFailedAt(position))) {
      // What a step that failed since did is not the result of the next one: that asks about it.
      return undefined;
    }
    if (path !== position && entry.positions?.some((at) => this.actions.isServedFrom(at))) {
      return undefined;
    }
    if (matches(entry, step)) {
      this.noteTaken(entry, path, position);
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
    const lost = doomed.map(([, left]) => left);
    this.refuseEffectLoss(lost);
    this.refuseCallLoss(lost);
    for (const [key] of doomed) {
      this.replayable.delete(key);
    }
    return undefined;
  }

  /** The step at `position` goes on with `entry`, which is under `path`, and has all that is part of it. */
  private noteTaken(entry: StepLedgerEntry, path: string, position: string): void {
    if (isCutRound(entry)) {
      // The code of its tools may start over: what that did is for its steps to come to.
      this.actions.standAt(position, new Set(functionCallsOf(entry).map(({ call }) => call)));
    } else {
      this.actions.noteReplayed(position, entry.inputHash);
    }
    for (const action of entry.actions ?? []) {
      if (!isWithin(action.place, position)) {
        this.actions.settle(action);
      }
    }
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
  }

  /** The items on record of the step at `position` cannot be read: it runs, and comes to what it did. */
  leaveUnread(position: string): void {
    this.actions.dropReplayed(position);
  }

  /**
   * This run came to the work at `path`, which code started and which is named by its input:
   * `namesakes` is how the paths of the same step begin with any. Work with no result on record
   * takes the place of any that the run did not come to, unless the run that did that came to both.
   *
   * @throws NoeticError `turn_stuck` when one of those had a lasting effect under another version.
   */
  noteReached({ prefix: namesakes, path }: Namesakes, isReplayed: boolean): void {
    this.reached.set(path, namesakes);
    this.unreached.get(namesakes)?.delete(path);
    if (isReplayed || this.isEmpty) {
      return;
    }
    const isSaved = (place: string): boolean => this.replayable.has(place);
    if (isSaved(path) || this.live.beneath(path).some(isSaved)) {
      return;
    }
    this.refuseEffectLoss(
      [
        ...this.unreachedOf(namesakes).values(),
      ]
        .flat()
        .filter((entry) => isSaved(entry.path) && !isBeside(entry, path)),
    );
  }

  /** The saved effects of those `namesakes` that this run has not come to, by the place of each. */
  private unreachedOf(namesakes: string): Map<string, StepLedgerEntry[]> {
    const known = this.unreached.get(namesakes);
    if (known) {
      return known;
    }
    const found = new Map<string, StepLedgerEntry[]>();
    for (const path of this.live.startingWith(namesakes)) {
      const entry = this.replayable.get(path);
      const place = namesakeAt(path, namesakes);
      if (entry?.effect === true && place !== undefined && !this.reached.has(place)) {
        found.set(place, [
          ...(found.get(place) ?? []),
          entry,
        ]);
      }
    }
    this.unreached.set(namesakes, found);
    return found;
  }

  /**
   * Whether this run came to the work that code started at `path`, or to what that is part of. It is
   * one of the `namesakes`, and what all of those are part of says nothing of any.
   */
  hasReached(path: string, namesakes: string): boolean {
    const place = namesakeAt(path, namesakes);
    return place === undefined || this.reached.has(place);
  }

  /**
   * The work that code started with other input beside the work at `path`, or beside what that is
   * part of, and that this run came to before now with no result on record: it comes again in the
   * next run, and takes the place of nothing (`isBeside`).
   */
  besideOf(path: string): string[] {
    return [
      ...this.reached,
    ]
      .filter(
        ([place, namesakes]) =>
          path.startsWith(namesakes) &&
          path !== place &&
          !isBeneath(path, place) &&
          !this.entries.has(place),
      )
      .map(([place]) => markOf(place));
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
    if (to === undefined) {
      return;
    }
    // The host went on past some steps. Any other recorded effect still stops the turn.
    const effect = lost.find(
      (entry) =>
        entry.effect === true &&
        entry.version !== undefined &&
        entry.version !== to &&
        !this.isAccepted(entry),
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
    if (!this.store || this.isRetired) {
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
      this.counts[refusal.reason] += 1;
      return false;
    }
    if (!this.isElsewhere(entry, position)) {
      await this.leave(this.actions.leftWithin(position));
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
      this.actions.noteFinished({
        place: position,
        call: entry.call,
      });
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
      this.effects.has(recorded.path) ||
      this.effects.hasWithin(position);
    return {
      ...recorded,
      ...(!recorded.path.startsWith(REPLAY_KEY_PREFIX)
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
            ...this.calls.get(position),
            ...this.actionsOf(recorded, position),
            // Only a newer version asks for them (`refuseEffectLoss`), and there can be many.
            ...(this.version !== undefined && besideIn(this.besideOf(position))),
          }
        : {}),
    };
  }

  /**
   * What the step at `position` did, for its `entry`: their own entries go. Not if some of it is not
   * known, or it is too much.
   */
  private actionsOf(entry: StepLedgerEntry, position: string): Pick<StepLedgerEntry, 'actions'> {
    const isElsewhere = this.isElsewhere(entry, position);
    const done = this.actions.doneBy(position);
    const isOwn = done.every(({ place }) => place === position);
    const isUnknown = done.some(({ call }) => call === undefined);
    if (!isElsewhere && (isOwn || isUnknown)) {
      return {};
    }
    const actions = done.flatMap(({ place, call, nth, key, isKept }) =>
      call === undefined || (isKept && !isElsewhere && isWithin(place, position))
        ? []
        : [
            {
              place,
              call,
              ...(nth && {
                nth,
              }),
              ...(key !== undefined && {
                key,
              }),
            },
          ],
    );
    return actions.length > MAX_ACTIONS
      ? {}
      : {
          actions,
        };
  }

  /** Whether the result of the step at `position` goes to a place of its own (`resultPlace`). */
  private isElsewhere({ path }: StepLedgerEntry, position: string): boolean {
    return path !== position && !path.startsWith(REPLAY_KEY_PREFIX);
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
    this.unreached.clear();
    this.numbers.clear();
    this.numbersBy.clear();
    this.actions.restart(path);
    for (const [name, [action, done]] of this.doneHere) {
      if (isWithin(action.place, path)) {
        this.done.set(name, done);
        this.doneHere.delete(name);
      }
    }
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
   * Drop entries at or beneath `path` AND purge all in-memory action/done/note state beneath
   * `path`, so a dropped open-graph path whose ID is reused after compaction in the same live
   * turn starts completely fresh.
   */
  async forgetWithin(path: string): Promise<void> {
    await this.dropWithin(path);
    this.effects.deleteWithin(path);
    this.actions.forgetWithin(path);
    this.begunAt = this.begunAt.filter((place) => !isWithin(place, path));
    this.begunIn = new Set(this.begunAt.flatMap(placesIn));
    this.sent = this.sent.filter((action) => !isWithin(action.place, path));
    this.carried = this.carried.filter((calls) => !isWithin(calls.path, path));
    this.deletePlaceMapsAndSetsWithin(path);
    this.pruneIndexedActionMapsWithin(path);
    this.deleteDoneMapsBeneath(path);
  }

  private deletePlaceMapsAndSetsWithin(path: string): void {
    for (const map of [
      this.callsAt,
      this.calls,
      this.topNumbers,
      this.numbers,
      this.numbersBy,
      this.connectionNotes,
      this.steerNotes,
      this.takenCalls,
      this.lostResults,
      this.reached,
      this.unreached,
    ]) {
      for (const key of map.keys()) {
        if (isWithin(key, path)) {
          map.delete(key);
        }
      }
    }
    for (const set of [
      this.movedFrom,
      this.newPlaces,
      this.olderPlaces,
      this.notRun,
      this.resultPlaces,
      this.results,
    ]) {
      for (const key of set) {
        if (isWithin(key, path)) {
          set.delete(key);
        }
      }
    }
  }

  private pruneIndexedActionMapsWithin(path: string): void {
    const pruneListMap = <T>(map: Map<string, T[]>, keep: (item: T) => boolean): void => {
      for (const [key, list] of map) {
        const kept = list.filter(keep);
        if (kept.length === 0) {
          map.delete(key);
        } else if (kept.length !== list.length) {
          map.set(key, kept);
        }
      }
    };
    for (const key of this.placesOf.keys()) {
      if (isWithin(key.slice(0, key.indexOf(' ')), path)) {
        this.placesOf.delete(key);
      }
    }
    pruneListMap(this.placesOf, (place) => !isWithin(place, path));
    pruneListMap(this.askedAt, (place) => !isWithin(place, path));
    pruneListMap(
      this.given,
      ([action, served]) => !isWithin(action.place, path) && !isWithin(served.by.place, path),
    );
  }

  private deleteDoneMapsBeneath(path: string): void {
    for (const map of [
      this.denied,
      this.done,
    ]) {
      for (const key of map.keys()) {
        if (isBeneath(key, path)) {
          map.delete(key);
        }
      }
    }
    for (const [key, [action]] of this.doneHere) {
      if (isBeneath(key, path) || isWithin(action.place, path)) {
        this.doneHere.delete(key);
      }
    }
  }

  /** Have the model steps at these paths go on from the calls of the turn that this one replaced. */
  carry(calls: ReadonlyArray<CarriedCalls>): void {
    this.carried = calls;
  }

  /**
   * What `carry` has for the model step at `path`: what was carried from that very path, or else,
   * given the step's `flowPath`, what no step has yet from the same place in the flow. A step of
   * that list has its own, also when one with another input came to its place first.
   */
  carriedTo(path: string, flowPath?: string): ReadonlyArray<unknown> {
    const isFree = (calls: CarriedCalls): boolean =>
      ![
        ...this.takenCalls.values(),
      ].includes(calls);
    const calls =
      this.takenCalls.get(path) ??
      this.carried.find((carried) => carried.path === path) ??
      this.carried.find(
        (carried) =>
          flowPath !== undefined &&
          (carried.flowPath ?? carried.path) === flowPath &&
          isFree(carried),
      );
    if (!calls) {
      return [];
    }
    this.takenCalls.set(path, calls);
    return calls.items;
  }

  /** The finished calls that only entries have which recording `entry` at `position` prunes. */
  private goingWith({ path }: StepLedgerEntry, position: string): CarriedCalls[] {
    // Another step with the same replay key ran elsewhere, and `entry` takes the place of its own.
    const replaced = path === position ? undefined : this.entries.get(path);
    const elsewhere = replaced
      ? callsOfEntry(replaced).filter(
          (calls) => calls.path !== position && !isBeneath(calls.path, position),
        )
      : [];
    const beneath = this.live.beneath(position).flatMap((at) => this.entries.get(at) ?? []);
    return [
      ...elsewhere,
      ...callsOfEntries(
        beneath.sort((a, b) => (this.live.get(a.path) ?? 0) - (this.live.get(b.path) ?? 0)),
        (at) => this.carriedTo(at),
      ),
    ];
  }

  /** `entry` with the finished calls of the entries that recording it at `position` prunes. */
  withCarriedCalls(entry: StepLedgerEntry, position = entry.path): StepLedgerEntry {
    const calls = this.goingWith(entry, position);
    const encoded = calls.length > 0 ? countedJsonOf(entry) : undefined;
    const carriedCalls =
      encoded === undefined ? [] : fittingCalls(calls, this.retention.maxEntryBytes, encoded);
    return carriedCalls.length === 0
      ? entry
      : {
          ...entry,
          carriedCalls,
        };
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
    this.done.clear();
    this.doneHere.clear();
    if (this.hasNotes) {
      // One that is left says nothing about a later run, whose steps are at other places.
      await tidyUp(async () => this.store?.clearActions?.(this.executionId));
      this.hasNotes = false;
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
    } catch {
      // Best-effort trail mark.
    }
  }

  private async deleteSeq(seq: number): Promise<void> {
    // A harness that was replaced must not delete what the new holder wrote.
    if (!this.isHeld) {
      return;
    }
    try {
      await this.store?.delete(this.executionId, seq);
    } catch {
      // Best-effort entry cleanup.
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
      };
    }
    const bytes = countedJsonOf(entry);
    if (bytes === undefined) {
      return {
        reason: 'droppedUnserialisable',
        message: 'its output does not survive JSON encoding',
      };
    }
    return isKept || fitsByteCap(bytes, this.retention.maxEntryBytes)
      ? undefined
      : {
          reason: 'droppedOversize',
          message: `step data exceeds maxEntryBytes (${this.retention.maxEntryBytes})`,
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

/** Whether `entry` is of a round whose calls may still run. */
function isCutRound({ kind, output }: StepLedgerEntry): boolean {
  return kind === ROUND_KIND && CutSchema.safeParse(output).success;
}

const CutSchema = z.object({
  cut: z.literal(true),
});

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
    return [
      ...this.startingWith(`${parent}/`),
      ...this.startingWith(`${parent}[`),
    ];
  }

  startingWith(prefix: string): string[] {
    const found: string[] = [];
    for (let i = lowerBound(this.sorted, prefix); i < this.sorted.length; i++) {
      const path = this.sorted[i];
      if (!path?.startsWith(prefix)) {
        break;
      }
      found.push(path);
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
