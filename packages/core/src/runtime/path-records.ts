/**
 * The paths of open graphs: `inParallel` steps with `onFailure: 'hold'` (spec 03
 * § Open Graphs). Each path has one record from the moment its graph starts until the
 * graph completes, kept beside the execution's held calls.
 *
 * The record is where the graph and the people who decide meet. A path starts, fails and
 * completes by a compare-and-set on it, and so is a decision made, so of a start and a
 * withdrawal, or of two decisions, exactly one wins, whichever processes they come from.
 */

import { storageGetMany } from '@noetic-tools/context';
import type { HeldCall, ParallelPath, StorageAdapter, StorageGuard } from '@noetic-tools/types';
import { z } from 'zod';
import { hashStepInput } from './durable/step-ledger';
import { KeyedQueue } from './keyed-queue';
import type { MayWrite } from './stored-record';
import { changeStored, clearStored, isNoRecord } from './stored-record';

//#region Types

const PathDecisionSchema = z.object({
  action: z
    .enum([
      'allow',
      'deny',
      'guide',
    ])
    .optional(),
  guidance: z.string().optional(),
  output: z.unknown().optional(),
  hasOutput: z.boolean().optional(),
});

/** @internal A decision on a path: an `action`, or an `output` when `hasOutput` is set. */
export type PathDecision = z.infer<typeof PathDecisionSchema>;

const PathRecordShape = z.object({
  callId: z.string(),
  id: z.string(),
  /** The graph's own place in the execution, which tells its paths from another graph's. */
  graph: z.string(),
  parallel: z.string(),
  dependsOn: z.array(z.string()),
  /** Those of `dependsOn` that had completed and were dropped before this path was made. */
  gone: z.array(z.string()).optional(),
  /** The JSON node of a path that was added while the graph was open. */
  node: z.unknown().optional(),
  /** The `nonce` of the graph's record that such a path was added to. */
  graphNonce: z.string().optional(),
  /** The path's position among the graph's paths. */
  index: z.number(),
  /** Hash of the graph's input: what is decided for one input does not count for another. */
  inputHash: z.string().optional(),
  /** Tells this record from an earlier one of the path, whose failures were other ones. */
  nonce: z.string(),
  /** Counts the times the path was set to run. */
  attempt: z.number(),
  state: z.enum([
    'pending',
    'running',
    'held',
    'done',
    'failed',
    'withdrawn',
    'skipped',
  ]),
  /** The output a person gave. On a `running` path it is kept in case the path fails. */
  output: z.unknown().optional(),
  hasOutput: z.literal(true).optional(),
  /** What the path last failed with, to show. */
  error: z
    .object({
      kind: z.string(),
      message: z.string(),
    })
    .optional(),
  /** The key of the call that it last failed for, when nobody knows whether that one acted. */
  about: z.string().optional(),
  /** What the path last failed with, as the graph can bring it back. */
  failure: z.unknown().optional(),
  /** The last decision, and the hash it was for: the same one again changes nothing. */
  decided: z
    .object({
      argsHash: z.string(),
      decision: PathDecisionSchema,
    })
    .optional(),
  /** Hashes of what was decided so far, about whichever failure: see `isCopy`. */
  given: z.array(z.string()).optional(),
  /** Set by a decision until the graph has acted on it: a parked turn has to be woken. */
  isNews: z.literal(true).optional(),
  /** The lease term of the run that last opened or wrote it: an earlier holder leaves it alone. */
  term: z.number().optional(),
  /** Immutable lease term at which this path generation was created (fences stale ledger writes after reuse). */
  bornTerm: z.number().optional(),
  /** The graph revision that added this path (fences stale swap-only resurrections after compaction). */
  addedRevision: z.number().optional(),
  /** The thread whose turn runs the graph. Records of earlier releases do not say. */
  threadId: z.string().optional(),
});

/** @internal A path of an open graph, as stored. */
export type PathRecord = z.infer<typeof PathRecordShape>;

/** Keeps fields that a later release put on the record itself, so that a change made here does not lose them. */
const PathRecordSchema: z.ZodType<PathRecord> = PathRecordShape.loose();

/** @internal A path that was decided about, and the decision's name (see `AcceptedDecision`). */
interface DecidedPath {
  readonly callId: string;
  readonly of: string | undefined;
  /** The same decision had been taken before. */
  readonly isAgain: boolean;
}

/** @internal A decision that storage has. */
export interface AcceptedDecision {
  /** Names it within its execution, whichever harness asks: see `HeldCalls.untaken`. */
  readonly of: string;
  /** It had been accepted before. */
  readonly isAgain: boolean;
}

/** @internal Called before storage says that a run took the decisions up. */
export type OnTaking = (
  executionId: string,
  names: ReadonlyArray<string | undefined>,
) => Promise<void>;

type DecisionResult =
  | {
      next: PathRecord;
    }
  | {
      refused: string;
    };

//#endregion

//#region Decisions

const ENDED: () => DecisionResult = () => ({
  refused: 'the path has ended',
});

function completed(record: PathRecord, output: unknown): DecisionResult {
  return {
    next: {
      ...record,
      state: 'done',
      output,
      hasOutput: true,
      isNews: true,
    },
  };
}

function moved(record: PathRecord, state: PathRecord['state']): DecisionResult {
  return {
    next: {
      ...record,
      state,
      isNews: true,
    },
  };
}

function decidePending(record: PathRecord, decision: PathDecision): DecisionResult {
  if (decision.hasOutput) {
    return completed(record, decision.output);
  }
  if (decision.action === 'deny') {
    // One set to run again after a failure goes back to having failed.
    return moved(record, record.error ? 'failed' : 'withdrawn');
  }
  return {
    refused: 'the path has not failed: give its output, or deny it so that it never starts',
  };
}

function decideRunning(record: PathRecord, decision: PathDecision): DecisionResult {
  if (!decision.hasOutput) {
    return {
      refused: 'the path is running: only an output can be given, for if it fails',
    };
  }
  if (record.hasOutput) {
    return {
      refused: 'the path was already given a different output',
    };
  }
  // The graph reads it when the path fails, so it brings no turn back: see `bringsBack`.
  return {
    next: {
      ...record,
      output: decision.output,
      hasOutput: true,
      isNews: true,
    },
  };
}

function decideHeld(record: PathRecord, decision: PathDecision): DecisionResult {
  if (decision.hasOutput) {
    return completed(record, decision.output);
  }
  if (decision.action === 'deny') {
    return moved(record, 'failed');
  }
  return moved(
    {
      ...record,
      attempt: record.attempt + 1,
    },
    'pending',
  );
}

const DECIDE: Record<
  PathRecord['state'],
  (record: PathRecord, decision: PathDecision) => DecisionResult
> = {
  pending: decidePending,
  running: decideRunning,
  held: decideHeld,
  done: ENDED,
  failed: ENDED,
  withdrawn: ENDED,
  skipped: ENDED,
};

/** @internal Why a decision that may have been made already, about something else, is not taken. */
export const MAYBE_A_COPY =
  'it may be a copy of the answer to an earlier question under this id: give the questionId of the one it is for (see harness.pending())';

/**
 * @internal How many different answers are remembered under one id. Once there are as many, any that
 * names no question may be a copy.
 */
export const MAX_EARLIER = 32;

function decisionHash(decision: PathDecision): string {
  return hashStepInput(decision) ?? '';
}

/** @internal What was decided about the path so far, for `PathRecord.given`. */
export function givenTo({ given, decided }: PathRecord): string[] | undefined {
  if (!decided) {
    return given;
  }
  const hashes = new Set(given).add(decisionHash(decided.decision));
  return [
    ...hashes,
  ].slice(0, MAX_EARLIER);
}

/**
 * Whether `decision` may be one that was made about an earlier failure of the path, delivered
 * again. One that names its failure by `argsHash` is none.
 */
function isCopy(record: PathRecord, decision: PathDecision, argsHash: string | undefined): boolean {
  const given = givenTo(record) ?? [];
  return (
    argsHash === undefined &&
    (given.length >= MAX_EARLIER || given.includes(decisionHash(decision)))
  );
}

function withDecided(record: PathRecord, decided: PathRecord['decided']): PathRecord {
  // The last one too, at once: an earlier release that writes the next failure drops `decided`.
  const next = {
    ...record,
    given: givenTo(record),
    decided,
  };
  return {
    ...next,
    given: givenTo(next),
  };
}

/** What `decision` makes of `record`: the next record, `undefined` for no change, or a refusal. */
function decide(
  record: PathRecord,
  decision: PathDecision,
  argsHash: string | undefined,
): DecisionResult | undefined {
  const last = record.decided;
  if (
    last &&
    JSON.stringify(last.decision) === JSON.stringify(decision) &&
    (argsHash === undefined || argsHash === last.argsHash)
  ) {
    return undefined;
  }
  const hash = pathArgsHash(record);
  if (argsHash !== undefined && argsHash !== hash) {
    return {
      refused: 'the answer is for a call with different arguments: the path has run since',
    };
  }
  if (isCopy(record, decision, argsHash)) {
    return {
      refused: MAYBE_A_COPY,
    };
  }
  if (decision.action === 'guide') {
    return {
      refused: 'a path takes an output, allow or deny, not guide',
    };
  }
  const result = DECIDE[record.state](record, decision);
  return 'refused' in result
    ? result
    : {
        next: withDecided(result.next, {
          argsHash: hash,
          decision,
        }),
      };
}

//#endregion

/** @internal Whether the path was decided about in a way that gives a turn at rest something to do. */
export function bringsBack({ isNews, state }: PathRecord): boolean {
  return isNews === true && state !== 'running';
}

/** @internal The name of the last decision on the path. */
export function decisionOf({ callId, decided }: PathRecord): string | undefined {
  return decided && `path:${callId}:${decided.argsHash}`;
}

/** @internal `record` once what was decided on it has been acted on. */
export function withoutNews({ isNews: _seen, ...record }: PathRecord): PathRecord {
  return record;
}

//#region Views

/** Ties an answer to one attempt of the path: what is decided about one failure is not for the next. */
function pathArgsHash(record: PathRecord): string {
  return (
    hashStepInput({
      path: record.id,
      nonce: record.nonce,
      attempt: record.attempt,
    }) ?? ''
  );
}

/** Nearest to `record`, the path that keeps it from starting: one that is over, before one that is held. */
function obstacleOf(
  record: PathRecord,
  siblings: ReadonlyMap<string, PathRecord>,
): PathRecord | undefined {
  const seen = new Set([
    record,
  ]);
  let held: PathRecord | undefined;
  // A set visits what is added to it while it is being walked.
  for (const path of seen) {
    for (const id of path.dependsOn) {
      if (path.gone?.includes(id)) {
        continue;
      }
      const dependency = siblings.get(id);
      if (dependency?.state === 'failed' || dependency?.state === 'withdrawn') {
        return dependency;
      }
      if (dependency?.state === 'held') {
        held ??= dependency;
      }
      if (dependency?.state === 'pending' || dependency?.state === 'skipped') {
        seen.add(dependency);
      }
    }
  }
  return held;
}

function describe(record: PathRecord, siblings: ReadonlyMap<string, PathRecord>): ParallelPath {
  const { id, callId, parallel, dependsOn, error } = record;
  const isWaiting = record.state === 'pending' || record.state === 'skipped';
  const obstacle = isWaiting ? obstacleOf(record, siblings) : undefined;
  const blocked = obstacle?.state === 'held' ? 'blocked' : 'skipped';
  return {
    id,
    callId,
    parallel,
    dependsOn,
    status: obstacle ? blocked : record.state,
    ...(obstacle && {
      blockedBy: obstacle.id,
    }),
    ...(error &&
      (record.state === 'held' || record.state === 'failed') && {
        error,
      }),
  };
}

/** @internal The paths behind `records`, each with what its dependencies make of it. */
export function describePaths(records: ReadonlyArray<PathRecord>): ParallelPath[] {
  const graphs = new Map<string, Map<string, PathRecord>>();
  for (const record of records) {
    const siblings = graphs.get(record.graph) ?? new Map<string, PathRecord>();
    siblings.set(record.id, record);
    graphs.set(record.graph, siblings);
  }
  return records.map((record) => describe(record, graphs.get(record.graph) ?? new Map()));
}

/** @internal A held path as hosts see it, like any held call. */
export function heldCallOf(record: PathRecord): HeldCall {
  return {
    callId: record.callId,
    questionId: pathArgsHash(record),
    name: record.id,
    args: null,
    argsHash: pathArgsHash(record),
    reason: 'path',
    path: describe(record, new Map()),
  };
}

//#endregion

/**
 * @internal The place of a path within its graph's: its id, with the characters that delimit a
 * place escaped, and for the second and later of several with one id, which of them it is.
 */
export function pathSegment(id: string, count = 1): string {
  const name = id.replace(/[%/,[\]]/g, encodeURIComponent);
  return count === 1 ? `[${name}]` : `[${name},${count}]`;
}

//#region PathRecords

/** The prefix every path record of an execution is under. */
export function pathPrefix(executionId: string): string {
  return `execution:${executionId}:path:`;
}

/** The prefix where cleared path marks are kept apart from live path records. */
export function clearedPrefix(executionId: string): string {
  return `execution:${executionId}:cleared:`;
}

const ClearedGivenSchema = z.object({
  given: z.array(z.string()).optional(),
});

/** @internal The path records of one harness's executions. */
export class PathRecords {
  private readonly queue = new KeyedQueue();

  constructor(
    private readonly storage: StorageAdapter,
    private readonly onTaking: OnTaking,
  ) {}

  /** The record of the path at `callId`, when there is one. */
  async load(executionId: string, callId: string): Promise<PathRecord | undefined> {
    const raw = await this.storage.get<unknown>(`${pathPrefix(executionId)}${callId}`);
    return PathRecordSchema.safeParse(raw).data;
  }

  /** Every path of the execution's open graphs, graph by graph, as each lists them. */
  async list(executionId: string): Promise<PathRecord[]> {
    const keys = await this.storage.list(pathPrefix(executionId));
    const raws = await storageGetMany<unknown>(this.storage, keys);
    return keys
      .flatMap((key) => {
        const parsed = PathRecordSchema.safeParse(raws.get(key));
        return parsed.success
          ? [
              parsed.data,
            ]
          : [];
      })
      .sort((a, b) => (a.graph === b.graph ? a.index - b.index : a.graph < b.graph ? -1 : 1));
  }

  /**
   * Replace the record of `callId` with what `next` makes of it, reading it again
   * whenever another process changed it first. `next` may answer `undefined` to leave it.
   * Resolves the record as it then stands.
   */
  change(
    executionId: string,
    callId: string,
    next: (record: PathRecord | undefined) => PathRecord | undefined,
    guard?: StorageGuard,
    verify?: (record: PathRecord | undefined, changed: PathRecord) => Promise<boolean>,
  ): Promise<PathRecord | undefined> {
    const key = `${pathPrefix(executionId)}${callId}`;
    // Without `swap`, only this queue keeps two changes in this process apart.
    return this.queue.run(key, async () => {
      // If a previously held+dropped path moved its `given` history off `path:` into `cleared:`,
      // merge those hashes back when creating a new record so `MAYBE_A_COPY` stays intact.
      let cachedClearedGiven: string[] | undefined;
      let checkedCleared = false;
      const clearedKey = `${clearedPrefix(executionId)}${callId}`;
      const withClearedGiven = async (
        record: PathRecord | undefined,
        changed: PathRecord,
      ): Promise<void> => {
        if (record === undefined && !checkedCleared) {
          checkedCleared = true;
          cachedClearedGiven = ClearedGivenSchema.safeParse(
            await this.storage.get<unknown>(clearedKey),
          ).data?.given;
        }
        if (cachedClearedGiven && cachedClearedGiven.length > 0) {
          const merged = [
            ...new Set([
              ...cachedClearedGiven,
              ...(changed.given ?? []),
            ]),
          ].slice(0, MAX_EARLIER);
          Object.assign(changed, {
            given: merged,
          });
        }
        if (record?.isNews && !changed.isNews) {
          await this.onTaking(executionId, [
            decisionOf(record),
          ]);
        }
      };
      return changeStored(
        this.storage,
        key,
        PathRecordSchema,
        next,
        withClearedGiven,
        guard,
        verify,
      );
    });
  }

  /**
   * Take a decision on the path that `name` names: its `callId`, or its id when no other
   * open path has it. Resolves the path's `callId`, `undefined` when there is no such path,
   * or why the decision is refused.
   */
  async decide(
    executionId: string,
    name: string,
    answer: {
      decision: PathDecision;
      argsHash?: string;
    },
    filter?: {
      readonly isLive: (record: PathRecord) => Promise<boolean>;
      readonly liveList: () => Promise<PathRecord[]>;
    },
  ): Promise<
    | DecidedPath
    | {
        refused: string;
      }
    | undefined
  > {
    const exact = await this.load(executionId, name);
    const exactLive =
      exact?.callId === name && (!filter || (await filter.isLive(exact))) ? exact : undefined;
    const named = exactLive
      ? [
          exactLive,
        ]
      : (filter ? await filter.liveList() : await this.list(executionId)).filter(
          (record) => record.id === name,
        );
    const [path, ...others] = named;
    if (!path) {
      return undefined;
    }
    if (others.length > 0) {
      return {
        refused: `${named.length} open paths have this id: name one by its callId (${named.map((record) => record.callId).join(', ')})`,
      };
    }
    let refused: string | undefined;
    let isAgain = false;
    const stored = await this.change(executionId, path.callId, (record) => {
      const result = record
        ? decide(record, answer.decision, answer.argsHash)
        : {
            refused: 'the path has ended',
          };
      refused = result && 'refused' in result ? result.refused : undefined;
      isAgain = result === undefined;
      return result && 'next' in result ? result.next : undefined;
    });
    return refused === undefined
      ? {
          callId: path.callId,
          of: stored && decisionOf(stored),
          isAgain,
        }
      : {
          refused,
        };
  }

  /** Whether `held` is still the failure that waits for a decision. */
  async isHeld(executionId: string, held: HeldCall): Promise<boolean> {
    const record = await this.load(executionId, held.callId);
    return record?.state === 'held' && pathArgsHash(record) === held.argsHash;
  }

  /**
   * Whether a path that this run's flow lacks could go on now, on a flow that has it. Only a
   * graph the run opened tells: it may have yet to come to another, or never come to it again.
   */
  async isLeftUndone(
    executionId: string,
    hasPath: (callId: string) => boolean,
    live?: ReadonlyArray<PathRecord>,
  ): Promise<boolean> {
    const records = live ?? (await this.list(executionId));
    const opened = new Set(
      records.filter(({ callId }) => hasPath(callId)).map(({ graph }) => graph),
    );
    const isDone = (graph: string, id: string): boolean =>
      records.some(
        (record) => record.graph === graph && record.id === id && record.state === 'done',
      );
    return records.some(
      ({ state, callId, graph, dependsOn, gone }) =>
        opened.has(graph) &&
        !hasPath(callId) &&
        (state === 'running' ||
          (state === 'pending' &&
            dependsOn.every((id) => gone?.includes(id) || isDone(graph, id)))),
    );
  }

  /**
   * Note that a run took the execution up. It goes by the records, so what was decided
   * before is no longer news, also of a graph the run never comes to.
   */
  async acknowledge(executionId: string, mayWrite: MayWrite): Promise<void> {
    for (const { callId, isNews } of await this.list(executionId)) {
      if (isNews) {
        await this.change(executionId, callId, (record) =>
          record && mayWrite(record) ? withoutNews(record) : undefined,
        );
      }
    }
  }

  /**
   * The run is done with these paths: forget them. Each ends first, so that what was decided about
   * it is noted, and nothing more is. Another path at the same place, of a turn that started over
   * since, is left alone.
   */
  async drop(
    executionId: string,
    records: ReadonlyArray<PathRecord>,
    mayWrite: MayWrite,
  ): Promise<void> {
    for (const { callId, nonce } of records) {
      await this.change(executionId, callId, (record) => {
        const isOver = record && DECIDE[record.state] === ENDED;
        return record?.nonce !== nonce || !mayWrite(record) || (isOver && !record.isNews)
          ? undefined
          : {
              ...withoutNews(record),
              ...(!isOver && {
                state: 'withdrawn',
              }),
            };
      });
    }
    for (const { callId, nonce } of records) {
      await this.clearIf(executionId, callId, (path) => path?.nonce === nonce && mayWrite(path));
    }
  }

  /**
   * Forget the path while its execution can still go on, if `isOurs` still says so of the record
   * that was read. Resolves whether it did.
   */
  clearIf(
    executionId: string,
    callId: string,
    isOurs: (path: PathRecord | undefined) => boolean | Promise<boolean>,
  ): Promise<boolean> {
    const key = `${pathPrefix(executionId)}${callId}`;
    return this.queue.run(key, () =>
      clearStored(this.storage, key, {
        isOurs: (raw) => isOurs(PathRecordSchema.safeParse(raw).data),
        leave: (raw) => {
          const { data } = PathRecordSchema.safeParse(raw);
          const given = data && givenTo(data);
          return (
            given && {
              given,
            }
          );
        },
      }),
    );
  }

  /**
   * Deletes a cleared mark at `callId` under `path:` so `list("execution:<id>:path:")` stays
   * O(live paths). Uses atomic `deleteIf` when supported so a stalled worker can never delete
   * a newer live `PathRecord` written at the same key.
   */
  deleteCleared(
    executionId: string,
    callId: string,
    isOurs: (raw: unknown) => boolean | Promise<boolean>,
    guard?: StorageGuard,
    onCleared?: (raw: unknown) => Promise<void>,
  ): Promise<boolean> {
    const key = `${pathPrefix(executionId)}${callId}`;
    return this.queue.run(key, async () => {
      if (!this.storage.deleteIf && this.storage.swap) {
        return false;
      }
      const raw = await this.storage.get<unknown>(key);
      if (raw === null || raw === undefined || !isNoRecord(raw)) {
        return false;
      }
      if (!(await isOurs(raw))) {
        return false;
      }
      await onCleared?.(raw);
      if (this.storage.deleteIf) {
        return this.storage.deleteIf({
          key,
          prev: raw,
          ...(guard && {
            guard,
          }),
        });
      }
      if (guard && !guard.check(await this.storage.get<unknown>(guard.key))) {
        return false;
      }
      await this.storage.delete(key);
      return true;
    });
  }

  /** Forget these paths of the execution, which is over. */
  async clear(executionId: string, callIds: ReadonlyArray<string>): Promise<void> {
    const keys = callIds.map((callId) => `${pathPrefix(executionId)}${callId}`);
    await Promise.all(keys.map((key) => this.queue.run(key, () => this.storage.delete(key))));
  }
}

//#endregion
