/**
 * The paths of open graphs: `inParallel` steps with `onFailure: 'hold'` (spec 03
 * § Open Graphs). Each path has one record from the moment its graph starts until the
 * graph completes, kept beside the execution's held calls.
 *
 * The record is where the graph and the people who decide meet. A path starts, fails and
 * completes by a compare-and-set on it, and so is a decision made, so of a start and a
 * withdrawal, or of two decisions, exactly one wins, whichever processes they come from.
 */

import type { StorageAdapter } from '@noetic-tools/context';
import { storageGetMany } from '@noetic-tools/context';
import type { HeldCall, ParallelPath } from '@noetic-tools/types';
import { z } from 'zod';
import { hashStepInput } from './durable/step-ledger';
import { KeyedQueue } from './keyed-queue';
import { changeStored } from './stored-record';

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
  /** What the path last failed with, as the graph can bring it back. */
  failure: z.unknown().optional(),
  /** The last decision, and the hash it was for: the same one again changes nothing. */
  decided: z
    .object({
      argsHash: z.string(),
      decision: PathDecisionSchema,
    })
    .optional(),
  /** Set by a decision until the graph has acted on it: a parked turn has to be woken. */
  isNews: z.literal(true).optional(),
});

/** @internal A path of an open graph, as stored. */
export type PathRecord = z.infer<typeof PathRecordShape>;

/** Keeps fields that a later release put on the record itself, so that a change made here does not lose them. */
const PathRecordSchema: z.ZodType<PathRecord> = PathRecordShape.loose();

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
  // No news: the graph reads it when the path fails.
  return {
    next: {
      ...record,
      output: decision.output,
      hasOutput: true,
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
  if (decision.action === 'guide') {
    return {
      refused: 'a path takes an output, allow or deny, not guide',
    };
  }
  const result = DECIDE[record.state](record, decision);
  return 'refused' in result
    ? result
    : {
        next: {
          ...result.next,
          decided: {
            argsHash: hash,
            decision,
          },
        },
      };
}

//#endregion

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

function pathPrefix(executionId: string): string {
  return `execution:${executionId}:path:`;
}

/** @internal The path records of one harness's executions. */
export class PathRecords {
  private readonly queue = new KeyedQueue();

  constructor(private readonly storage: StorageAdapter) {}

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
  ): Promise<PathRecord | undefined> {
    const key = `${pathPrefix(executionId)}${callId}`;
    // Without `swap`, only this queue keeps two changes in this process apart.
    return this.queue.run(key, () => changeStored(this.storage, key, PathRecordSchema, next));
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
  ): Promise<
    | {
        callId: string;
      }
    | {
        refused: string;
      }
    | undefined
  > {
    const records = await this.list(executionId);
    const exact = records.find((record) => record.callId === name);
    const named = exact
      ? [
          exact,
        ]
      : records.filter((record) => record.id === name);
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
    await this.change(executionId, path.callId, (record) => {
      const result = record
        ? decide(record, answer.decision, answer.argsHash)
        : {
            refused: 'the path has ended',
          };
      refused = result && 'refused' in result ? result.refused : undefined;
      return result && 'next' in result ? result.next : undefined;
    });
    return refused === undefined
      ? {
          callId: path.callId,
        }
      : {
          refused,
        };
  }

  /** Whether `held` is still the failure that waits for a decision. */
  async isHeld(executionId: string, held: HeldCall): Promise<boolean> {
    const record = (await this.list(executionId)).find(({ callId }) => callId === held.callId);
    return record?.state === 'held' && pathArgsHash(record) === held.argsHash;
  }

  /**
   * Whether a path that this run's flow lacks could go on now, on a flow that has it. Only a
   * graph the run opened tells: it may have yet to come to another, or never come to it again.
   */
  async isLeftUndone(executionId: string, hasPath: (callId: string) => boolean): Promise<boolean> {
    const records = await this.list(executionId);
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
  async acknowledge(executionId: string): Promise<void> {
    for (const { callId, isNews } of await this.list(executionId)) {
      if (isNews) {
        await this.change(executionId, callId, (record) => record && withoutNews(record));
      }
    }
  }

  /** Forget these paths, or every path of the execution. */
  async clear(executionId: string, callIds?: ReadonlyArray<string>): Promise<void> {
    const prefix = pathPrefix(executionId);
    const keys =
      callIds?.map((callId) => `${prefix}${callId}`) ?? (await this.storage.list(prefix));
    await Promise.all(keys.map((key) => this.queue.run(key, () => this.storage.delete(key))));
  }
}

//#endregion
