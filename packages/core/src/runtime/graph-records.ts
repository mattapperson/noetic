/**
 * The open graphs that take additions: JSON `inParallel` nodes with `open: true` (spec 03
 * § Adding Paths). Each has one record from the moment it starts until it is over, beside
 * the records of its paths.
 *
 * A change to a graph touches several records, and storage changes one at a time. So a
 * change is first written, whole, into the graph's record: that one compare-and-set is what
 * makes it, after it was checked against the record it replaces. Then it is carried out,
 * and taken off the record again. Whoever finds a change that its process never carried out
 * does so first: every part of that can be done twice.
 */

import { storageGetMany } from '@noetic-tools/context';
import type {
  OpenGraphRetention,
  PathsReceipt,
  PathsRefusal,
  StorageAdapter,
  StorageGuard,
} from '@noetic-tools/types';
import { pathDependencyProblem } from '@noetic-tools/types';
import { z } from 'zod';
import { jsonDigest } from '../util/json';
import { isBeneath } from './durable/parking';
import type { CompactionStats } from './graph-compaction';
import { deleteConditional, planRetentionCompaction, runCompactionSweep } from './graph-compaction';
import { KeyedQueue } from './keyed-queue';
import type { AcceptedDecision, OnTaking, PathRecord, PathRecords } from './path-records';
import { clearedPrefix, describePaths, MAX_EARLIER, pathPrefix, pathSegment } from './path-records';
import type { MayWrite } from './stored-record';
import { always, changeStored, clearStored, isNoRecord } from './stored-record';

//#region Types

const AddedPathSchema = z.object({
  callId: z.string(),
  id: z.string(),
  dependsOn: z.array(z.string()),
  gone: z.array(z.string()).optional(),
  index: z.number(),
  nonce: z.string(),
  node: z.unknown(),
});

/** A path as an addition makes it. */
type AddedPath = z.infer<typeof AddedPathSchema>;

const CompactOpSchema = z.object({
  throughRevision: z.number(),
  beforeMs: z.number().optional(),
  maxKeys: z.number().optional(),
});

const LastCompactedSchema = z.object({
  id: z.string(),
  additions: z.number(),
  tombstones: z.number(),
  clearedMarks: z.number(),
  throughRevision: z.number(),
});

const OperationSchema = z.object({
  /** Tells this change from every other. */
  id: z.string(),
  add: z
    .object({
      key: z.string(),
      hash: z.string(),
      paths: z.array(AddedPathSchema),
    })
    .optional(),
  drop: z
    .array(
      z.object({
        callId: z.string(),
        isDone: z.boolean(),
        nonce: z.string().optional(),
      }),
    )
    .optional(),
  compact: CompactOpSchema.optional(),
});

type Operation = z.infer<typeof OperationSchema>;

const GraphRecordShape = z.object({
  /** The graph's place in the execution. */
  graph: z.string(),
  /** Tells this record from an earlier one of the graph, before its turn started over. */
  nonce: z.string().optional(),
  parallel: z.string(),
  inputHash: z.string().optional(),
  /** The position of the next path to be added. */
  next: z.number(),
  /** Counts the changes made. */
  revision: z.number(),
  closed: z.literal(true).optional(),
  /** A change that is made, and may have to be carried out yet. */
  pending: OperationSchema.optional(),
  /** Set by a change until the graph has acted on it: a parked turn has to be woken. */
  isNews: z.literal(true).optional(),
  /** The last `revision` that a run has acted on. */
  heard: z.number().optional(),
  /** Revisions since then that are no decision of their own: a drop, and the one that closed it. */
  unnamed: z.array(z.number()).optional(),
  /** Paths that were dropped, by `callId`, whose results the turn has yet to delete. */
  leftovers: z.array(z.string()).optional(),
  /** Nonces of paths currently in `leftovers`, by `callId`, so stale turns never clear a reused path. */
  leftoverNonces: z.record(z.string(), z.string()).optional(),
  /** Statically declared path `callId`s from the workflow document (never compacted). */
  declared: z.array(z.string()).optional(),
  /** Highest revision at which a `drop` was committed (avoids unnecessary retention scans). */
  lastDropRevision: z.number().optional(),
  /** The lease term of the run that last opened or wrote it: an earlier holder leaves it alone. */
  term: z.number().optional(),
  /** Highest graph revision whose tombstones, addition receipts, and cleared marks have been pruned. */
  compactedRevision: z.number().optional(),
  /** Lease term at the time of compaction (used to fence older writers). */
  compactedTerm: z.number().optional(),
  /** Fixed-size summary of the most recent completed compaction, for concurrent callers. */
  lastCompacted: LastCompactedSchema.optional(),
  /** The thread whose turn runs the graph, which the paths added to it take over. */
  threadId: z.string().optional(),
});

/** @internal An open graph that takes additions, as stored. */
export type GraphRecord = z.infer<typeof GraphRecordShape>;

/** Keeps fields that a later release put on the record. */
const GraphRecordSchema: z.ZodType<GraphRecord> = GraphRecordShape.loose();

const AdditionSchema = z.object({
  hash: z.string(),
  /** The graph's `revision` that it made. */
  revision: z.number().optional(),
  /** Epoch ms from harness clock when the addition was recorded. */
  at: z.number().optional(),
  graphNonce: z.string().optional(),
});

const DroppedSchema = z.object({
  isDone: z.boolean(),
  /** The graph's `revision` at which the path was dropped. */
  revision: z.number().optional(),
  /** Epoch ms from harness clock when the path was dropped. */
  at: z.number().optional(),
  /** True for a statically declared path from the document (tombstone is never compacted). */
  isDeclared: z.literal(true).optional(),
  graphNonce: z.string().optional(),
});

const GivenMarkSchema = z.object({
  given: z.array(z.string()).optional(),
  writeId: z.string().optional(),
  graphNonce: z.string().optional(),
});

/** What a change made says which record of the graph it was made to; one of an earlier release does not. */
const MadeSchema = z.object({
  graphNonce: z.string().optional(),
  revision: z.number().optional(),
  addedRevision: z.number().optional(),
  isDeclared: z.literal(true).optional(),
  nonce: z.string().optional(),
});

/** @internal A path that was dropped, and whether it had completed. */
export type DroppedPath = z.infer<typeof DroppedSchema>;

/** A node as the records need to know it. */
interface NodeToAdd {
  readonly id: string;
  readonly dependsOn?: ReadonlyArray<string>;
}

/** @internal A change to a graph. */
export type GraphChange =
  | {
      readonly add: {
        readonly key: string;
        /** Names the content: the same key with another is refused. */
        readonly hash: string;
        /** The nodes, checked. Throws a `GraphRefusal` for one that cannot be taken. */
        nodes(): ReadonlyArray<NodeToAdd>;
      };
    }
  | {
      readonly close: true;
    }
  | {
      readonly drop: ReadonlyArray<string>;
    }
  | {
      readonly compact: {
        readonly beforeRevision?: number;
        readonly beforeMs?: number;
        readonly maxKeys?: number;
        readonly term?: number;
      };
    };

/** @internal Why a change was refused. Nothing changed. */
export class GraphRefusal extends Error {
  constructor(
    readonly code: PathsRefusal,
    readonly reason: string,
  ) {
    super(reason);
  }
}

interface StoredGraph {
  /** What storage holds, to compare with. */
  readonly raw: unknown;
  readonly record: GraphRecord;
}

/** @internal A change that was made, now or before. */
export interface AppliedChange {
  readonly receipt: PathsReceipt;
  /** Unset for one that gives a run nothing to do. */
  readonly decision?: AcceptedDecision;
}

/** What a change makes of a graph's record. */
interface PlannedChange {
  /** Unset when the change was made before. */
  readonly next?: GraphRecord;
  readonly of?: string;
  readonly compacted?: CompactionStats;
}

/** @internal A graph within an execution. */
export interface GraphPlace {
  readonly executionId: string;
  readonly graph: string;
}

//#endregion

//#region Keys

const graphPrefix = (executionId: string): string => `execution:${executionId}:graph:`;

const additionPrefix = ({ executionId, graph }: GraphPlace): string =>
  `execution:${executionId}:addition:${graph}[`;

/** The key is hashed: a host may choose a longer one than storage takes. */
const additionKey = async (place: GraphPlace, key: string): Promise<string> =>
  `${additionPrefix(place)}${await jsonDigest(key)}]`;

/**
 * Legacy drop-tombstone key written by earlier releases (read-only compatibility here;
 * new drops write only `gone:<nonce>:<callId>` when `graph.nonce` is set).
 */
const droppedKey = (executionId: string, callId: string): string =>
  `execution:${executionId}:dropped:${callId}`;

const goneKey = (executionId: string, graph: Pick<GraphRecord, 'nonce'>): string =>
  `execution:${executionId}:gone:${graph.nonce}:`;

/**
 * Where it says that a path was dropped. Reads check both `gone:` and legacy `dropped:` for
 * backwards compatibility with earlier releases; writes only use `gone:` when `graph.nonce` is set.
 */
const readDroppedKeys = (
  executionId: string,
  graph: Pick<GraphRecord, 'nonce'>,
  callId: string,
): string[] => [
  ...(graph.nonce === undefined
    ? []
    : [
        `${goneKey(executionId, graph)}${callId}`,
      ]),
  droppedKey(executionId, callId),
];

const writeDroppedKeys = (
  executionId: string,
  graph: Pick<GraphRecord, 'nonce'>,
  callId: string,
): string[] =>
  graph.nonce === undefined
    ? [
        droppedKey(executionId, callId),
      ]
    : [
        `${goneKey(executionId, graph)}${callId}`,
      ];

const clearedKey = (executionId: string, callId: string): string =>
  `${clearedPrefix(executionId)}${callId}`;

/** Child prefixes stored for the graphs of an execution (excluding `graph:` and `path:`). */
const graphChildPrefixes = (executionId: string): string[] => [
  `execution:${executionId}:addition:`,
  droppedKey(executionId, ''),
  `execution:${executionId}:gone:`,
  clearedPrefix(executionId),
];

/** What is stored of the graphs of an execution, but for their paths. */
const graphPrefixes = (executionId: string): string[] => [
  graphPrefix(executionId),
  ...graphChildPrefixes(executionId),
];

/** The name of the change that made `revision` of the graph, or that closed it. */
const changeName = ({ graph, nonce }: GraphRecord, revision: number | 'closed'): string =>
  `graph:${nonce ?? graph}@${revision}`;

/**
 * @internal Whether `made`, by a change to the graph, is of an earlier record of it. The turn
 * started over since, as another process was still making the change: it does not count.
 */
export function isOfEarlier(
  { nonce }: Pick<GraphRecord, 'nonce'>,
  { graphNonce }: z.infer<typeof MadeSchema>,
): boolean {
  return graphNonce !== undefined && graphNonce !== nonce;
}

const madeTo = ({ nonce }: GraphRecord): z.infer<typeof MadeSchema> =>
  nonce === undefined
    ? {}
    : {
        graphNonce: nonce,
      };

/** As long as any key that has a `callId` in it. */
const trialKey = (executionId: string, callId: string): string =>
  `execution:${executionId}:storable:${'0'.repeat(36)}:${callId}`;

//#endregion

//#region Helpers

/** Tries at making a change while others keep changing the graph. */
const MAX_TRIES = 100;

/** Default batch limit for background retention compaction per turn wake. */
const RETENTION_BATCH_LIMIT = 200;

const ENDED: ReadonlySet<string> = new Set([
  'done',
  'failed',
  'withdrawn',
  'skipped',
]);

/** @throws GraphRefusal for ids that repeat, and for dependencies between `nodes` that cannot run. */
function checkTogether(nodes: ReadonlyArray<NodeToAdd>): void {
  const ids = new Set(nodes.map(({ id }) => id));
  if (ids.size !== nodes.length) {
    const twice = nodes.find(({ id }, index) => nodes.findIndex((node) => node.id === id) < index);
    throw new GraphRefusal('invalid', `two of the added paths have the id '${twice?.id}'`);
  }
  const problem = pathDependencyProblem(
    nodes.map(({ id, dependsOn }) => ({
      id,
      dependsOn: dependsOn?.filter((dependency) => ids.has(dependency)),
    })),
  );
  if (problem) {
    throw new GraphRefusal('invalid', problem.message);
  }
}

function isCompactedRevision(
  graph: Pick<GraphRecord, 'compactedRevision'>,
  rev: number | undefined,
): boolean {
  return rev !== undefined && rev <= (graph.compactedRevision ?? 0);
}

function isDroppedCompacted(
  graph: Pick<GraphRecord, 'compactedRevision' | 'declared'>,
  callId: string,
  dropped: Pick<DroppedPath, 'revision' | 'isDeclared'>,
): boolean {
  if (dropped.isDeclared || graph.declared?.includes(callId)) {
    return false;
  }
  return isCompactedRevision(graph, dropped.revision);
}

function pathRecordOf(
  graph: GraphRecord,
  path: AddedPath,
  given?: ReadonlyArray<string>,
): PathRecord {
  const bornTerm = Math.max(graph.term ?? 0, graph.compactedTerm ?? 0);
  return {
    ...path,
    ...madeTo(graph),
    graph: graph.graph,
    parallel: graph.parallel,
    addedRevision: graph.revision + 1,
    ...(bornTerm > 0 && {
      bornTerm,
    }),
    ...(given &&
      given.length > 0 && {
        given: [
          ...given,
        ],
      }),
    ...(graph.inputHash !== undefined && {
      inputHash: graph.inputHash,
    }),
    ...(graph.threadId !== undefined && {
      threadId: graph.threadId,
    }),
    attempt: 1,
    state: 'pending',
  };
}

/** The names of the changes that no run has acted on. */
function untakenOf(record: GraphRecord): string[] {
  const { revision, heard = 0, isNews, closed, pending, unnamed = [] } = record;
  const last = pending ? revision + 1 : revision;
  const since = isNews ? heard : revision;
  return [
    ...Array.from(
      {
        length: last - since,
      },
      (_, i) => since + 1 + i,
    )
      .filter(
        (made) =>
          !unnamed.includes(made) && !((pending?.drop || pending?.compact) && made > revision),
      )
      .map((made) => changeName(record, made)),
    ...(isNews && closed
      ? [
          changeName(record, 'closed'),
        ]
      : []),
  ];
}

/** `record` once `pending` has been carried out. */
function carriedOut(
  { pending, ...record }: GraphRecord,
  compactedStats?: CompactionStats,
): GraphRecord {
  const dropped = pending?.drop?.map(({ callId }) => callId) ?? [];
  const nextRevision = record.revision + 1;
  if (pending?.compact) {
    const isCaughtUp =
      !record.isNews &&
      (record.heard ?? 0) >= record.revision &&
      (record.leftovers?.length ?? 0) === 0;
    const through = compactedStats?.throughRevision ?? record.compactedRevision;
    // If every revision up to `record.revision` was compacted and the graph is caught up,
    // advance `compactedRevision` to `nextRevision` too so repeat `compact: {}` is a no-op.
    const nextCompacted =
      isCaughtUp && through !== undefined && through >= record.revision ? nextRevision : through;
    return {
      ...record,
      revision: nextRevision,
      ...(nextCompacted !== undefined && {
        compactedRevision: nextCompacted,
      }),
      ...(compactedStats && {
        lastCompacted: {
          id: pending.id,
          ...compactedStats,
        },
      }),
      ...(isCaughtUp
        ? {
            heard: nextRevision,
          }
        : {
            unnamed: [
              ...(record.unnamed ?? []),
              nextRevision,
            ],
          }),
    };
  }
  const nextLeftoverNonces: Record<string, string> = {
    ...(record.leftoverNonces ?? {}),
  };
  for (const item of pending?.drop ?? []) {
    if (item.nonce !== undefined) {
      nextLeftoverNonces[item.callId] = item.nonce;
    }
  }
  const hasLeftoverNonces = Object.keys(nextLeftoverNonces).length > 0;
  return {
    ...record,
    revision: nextRevision,
    // Only the running turn deletes what is left of a dropped path, whenever it next runs.
    ...(dropped.length > 0 && {
      leftovers: [
        ...(record.leftovers ?? []),
        ...dropped,
      ],
      ...(hasLeftoverNonces && {
        leftoverNonces: nextLeftoverNonces,
      }),
      lastDropRevision: nextRevision,
    }),
    ...(pending?.add
      ? {
          isNews: true,
        }
      : {
          unnamed: [
            ...(record.unnamed ?? []),
            nextRevision,
          ],
        }),
  };
}

/** `record` of a graph that is over, or undefined for one that says so already. */
function ended({ pending, isNews, ...record }: GraphRecord): GraphRecord | undefined {
  return record.closed && !pending && !isNews
    ? undefined
    : {
        ...record,
        closed: true,
      };
}

//#endregion

//#region GraphRecords

/** @internal The graph records of one harness's executions. */
export class GraphRecords {
  private readonly queue = new KeyedQueue();
  /** Per-graph retention scan cache to avoid O(N²) scans on hot-path `add`s during `minAgeMs` windows. */
  private readonly retentionCache = new Map<
    string,
    {
      readonly nextMinAgeAt?: number;
      readonly lastDropRevision: number;
      readonly compactedRevision: number;
      readonly leftoversCount: number;
    }
  >();

  constructor(
    private readonly storage: StorageAdapter,
    private readonly paths: PathRecords,
    private readonly onTaking: OnTaking,
    private readonly clock: () => number = Date.now,
  ) {}

  /** The graph starts, or goes on: its record as an earlier run left it, or a new one. */
  open(
    executionId: string,
    start: Pick<GraphRecord, 'graph' | 'parallel' | 'inputHash' | 'next' | 'term' | 'threadId'> & {
      readonly declared?: ReadonlyArray<string>;
    },
    mayWrite: MayWrite = always,
    guard?: StorageGuard,
  ): Promise<GraphRecord> {
    const place = {
      executionId,
      graph: start.graph,
    };
    const startDeclared = [
      ...new Set(start.declared ?? []),
    ];
    return this.exclusive(executionId, async () => {
      await this.change(
        place,
        (record) => {
          if (!mayWrite(record)) {
            return undefined;
          }
          if (!record) {
            const { declared: _ignored, ...rest } = start;
            return {
              ...rest,
              declared: startDeclared,
              lastDropRevision: 0,
              nonce: crypto.randomUUID(),
              revision: 0,
            };
          }
          // A later release may declare more paths, and give one that was added a place among them.
          const next = Math.max(record.next, start.next);
          const mergedDeclared = [
            ...new Set([
              ...(record.declared ?? []),
              ...startDeclared,
            ]),
          ];
          const declaredChanged =
            record.declared === undefined || mergedDeclared.length !== record.declared.length;
          const { inputHash, term = record.term, threadId = record.threadId } = start;
          return record.inputHash === inputHash &&
            record.next === next &&
            record.term === term &&
            record.threadId === threadId &&
            !declaredChanged
            ? undefined
            : {
                ...record,
                inputHash,
                next,
                term,
                threadId,
                declared: mergedDeclared,
              };
        },
        guard,
      );
      const record = await this.carryOut(place);
      if (!record) {
        throw new Error(`The record of graph '${start.parallel}' was deleted as it was opened.`);
      }
      return record;
    });
  }

  /** The graph's record, with no change left to carry out; `undefined` once the graph is over. */
  current(executionId: string, graph: string): Promise<GraphRecord | undefined> {
    return this.exclusive(executionId, () =>
      this.carryOut({
        executionId,
        graph,
      }),
    );
  }

  /** Whether the graph has a change the run has not acted on. */
  async isChanged(executionId: string, graph: string): Promise<boolean> {
    const stored = await this.read({
      executionId,
      graph,
    });
    const { pending, isNews, leftovers } = stored?.record ?? {};
    return pending !== undefined || isNews === true || leftovers !== undefined;
  }

  /** The run has acted on `seen`: what changed since is still news. */
  async acknowledge(
    executionId: string,
    { graph, revision, leftovers }: GraphRecord,
    mayWrite: MayWrite = always,
    guard?: StorageGuard,
  ): Promise<void> {
    const place = {
      executionId,
      graph,
    };
    await this.exclusive(executionId, () =>
      this.change(
        place,
        (record) => {
          if (!record || !mayWrite(record) || (!record.isNews && !record.leftovers)) {
            return undefined;
          }
          const {
            isNews,
            heard = 0,
            leftovers: left,
            leftoverNonces: leftNonces,
            unnamed = [],
            ...rest
          } = record;
          const remaining = left?.filter((callId) => !leftovers?.includes(callId)) ?? [];
          const remainingNonces =
            leftNonces && remaining.length > 0
              ? Object.fromEntries(
                  remaining.flatMap((callId) =>
                    leftNonces[callId] !== undefined
                      ? [
                          [
                            callId,
                            leftNonces[callId],
                          ] as const,
                        ]
                      : [],
                  ),
                )
              : undefined;
          const nextHeard = Math.max(heard, revision);
          return {
            ...rest,
            heard: nextHeard,
            unnamed: unnamed.filter((made) => made > nextHeard),
            ...(isNews &&
              record.revision !== revision && {
                isNews,
              }),
            ...(remaining.length > 0 && {
              leftovers: remaining,
            }),
            ...(remainingNonces &&
              Object.keys(remainingNonces).length > 0 && {
                leftoverNonces: remainingNonces,
              }),
          };
        },
        guard,
      ),
    );
  }

  /** Note that a run took the execution up: it goes by the records as they are. */
  async acknowledgeAll(executionId: string, mayWrite: MayWrite): Promise<void> {
    for (const { record: stored } of await this.list(executionId)) {
      const record = await this.current(executionId, stored.graph);
      if (record?.isNews) {
        await this.acknowledge(
          executionId,
          {
            ...record,
            leftovers: undefined,
          },
          mayWrite,
        );
      }
    }
  }

  /** Whether a change landed since a run last took the execution up. */
  async hasNews(executionId: string): Promise<boolean> {
    return (await this.list(executionId)).some(
      ({ record }) => record.isNews === true || record.pending?.add !== undefined,
    );
  }

  /** The names of the changes that no run has acted on. A drop, which wakes nothing, can be among them. */
  async untaken(executionId: string): Promise<string[]> {
    return (await this.list(executionId)).flatMap(({ record }) => untakenOf(record));
  }

  /** What the dropped path at `callId` was, or `undefined` for one that was not dropped. */
  async dropped(place: GraphPlace, callId: string): Promise<DroppedPath | undefined> {
    const current = await this.read(place);
    return current && this.droppedFrom(place.executionId, current.record, callId);
  }

  /** Point-lookup dropped tombstones for a specific list of `callId`s (O(callIds.length)). */
  async droppedAmong(
    place: GraphPlace,
    callIds: ReadonlyArray<string>,
  ): Promise<ReadonlyMap<string, DroppedPath>> {
    if (callIds.length === 0) {
      return new Map();
    }
    const current = await this.read(place);
    if (!current) {
      return new Map();
    }
    const keysByCallId = callIds.map((callId) => ({
      callId,
      keys: readDroppedKeys(place.executionId, current.record, callId),
    }));
    const raws = await storageGetMany<unknown>(
      this.storage,
      keysByCallId.flatMap(({ keys }) => keys),
    );
    const found = new Map<string, DroppedPath>();
    for (const { callId, keys } of keysByCallId) {
      for (const key of keys) {
        const dropped = DroppedSchema.safeParse(raws.get(key)).data;
        if (
          dropped &&
          !isOfEarlier(current.record, dropped) &&
          !isDroppedCompacted(current.record, callId, dropped)
        ) {
          found.set(callId, dropped);
          break;
        }
      }
    }
    return found;
  }

  /**
   * Filters `paths` to those still live on their owning graph (excluding paths from an earlier
   * graph nonce or whose `addedRevision <= compactedRevision`, e.g. a crashed swap-only worker's
   * resurrected ghost). Performs point lookups only for graphs actually referenced by `paths`.
   */
  async filterLivePaths(
    executionId: string,
    paths: ReadonlyArray<PathRecord>,
  ): Promise<PathRecord[]> {
    if (paths.length === 0) {
      return [];
    }
    const graphIds = [
      ...new Set(paths.map((path) => path.graph)),
    ];
    const keys = graphIds.map((graph) => `${graphPrefix(executionId)}${graph}`);
    const raws = await storageGetMany<unknown>(this.storage, keys);
    const graphsById = new Map<string, GraphRecord>();
    for (let i = 0; i < graphIds.length; i += 1) {
      const parsed = GraphRecordSchema.safeParse(raws.get(keys[i])).data;
      if (parsed) {
        graphsById.set(graphIds[i], parsed);
      }
    }
    return paths.filter((path) => {
      const graph = graphsById.get(path.graph);
      return (
        graph === undefined ||
        (!isOfEarlier(graph, path) && !isCompactedRevision(graph, path.addedRevision))
      );
    });
  }

  /** Whether `path` is still live on its owning graph (not from an earlier nonce or compacted revision). */
  async isLivePath(executionId: string, path: PathRecord): Promise<boolean> {
    const stored = await this.read({
      executionId,
      graph: path.graph,
    });
    return (
      stored === undefined ||
      (!isOfEarlier(stored.record, path) && !isCompactedRevision(stored.record, path.addedRevision))
    );
  }

  /** Highest lease term recorded on the graph (including `compactedTerm`), for fencing stale writers. */
  async fencedTermOf(place: GraphPlace): Promise<number> {
    const current = await this.read(place);
    return current ? Math.max(current.record.term ?? 0, current.record.compactedTerm ?? 0) : 0;
  }

  /** The `callId` of every path of the graph that was dropped. */
  async droppedOf(executionId: string, graph: string): Promise<ReadonlySet<string>> {
    const current = await this.read({
      executionId,
      graph,
    });
    if (!current) {
      return new Set();
    }
    const listed = await Promise.all(
      readDroppedKeys(executionId, current.record, '').map(async (prefix) =>
        (await this.storage.list(`${prefix}${graph}[`)).map((key) => key.slice(prefix.length)),
      ),
    );
    const callIds = [
      ...new Set(listed.flat()),
    ];
    const found = await this.droppedAmong(
      {
        executionId,
        graph,
      },
      callIds,
    );
    return new Set(found.keys());
  }

  private resolveRetentionCheck(
    place: GraphPlace,
    record: GraphRecord,
    retention: OpenGraphRetention,
    now: number,
  ): {
    readonly cacheKey: string;
    readonly lastDropRevision: number;
    readonly compactedRevision: number;
    readonly leftoversCount: number;
    readonly sameDropState: boolean;
    readonly cachedNextMinAgeAt?: number;
    readonly checkMinAge: boolean;
    readonly checkMaxTombstones: boolean;
  } {
    const cacheKey = `${place.executionId}:${place.graph}:${record.nonce ?? ''}:${retention.minAgeMs ?? ''}:${retention.maxTombstones ?? ''}`;
    const lastDropRevision = record.lastDropRevision ?? record.heard ?? 0;
    const compactedRevision = record.compactedRevision ?? 0;
    const leftoversCount = record.leftovers?.length ?? 0;
    const cached = this.retentionCache.get(cacheKey);
    const sameDropState =
      cached !== undefined &&
      cached.lastDropRevision === lastDropRevision &&
      cached.compactedRevision === compactedRevision &&
      cached.leftoversCount === leftoversCount;
    const checkMinAge =
      retention.minAgeMs !== undefined &&
      (!sameDropState || cached.nextMinAgeAt === undefined || now >= cached.nextMinAgeAt);
    const checkMaxTombstones = retention.maxTombstones !== undefined && !sameDropState;
    return {
      cacheKey,
      lastDropRevision,
      compactedRevision,
      leftoversCount,
      sameDropState,
      cachedNextMinAgeAt: cached?.nextMinAgeAt,
      checkMinAge,
      checkMaxTombstones,
    };
  }

  /**
   * Runs bounded background compaction according to a declarative retention policy.
   * Pre-checks eligibility before writing `pending.compact` so wakes with nothing
   * expired or over cap incur zero graph CAS writes, and caches the earliest uncompacted
   * expiry so hot-path `add`s within a `minAgeMs` window avoid O(N²) scans.
   */
  async compactByRetention(
    place: GraphPlace,
    retention: OpenGraphRetention,
    term?: number,
  ): Promise<void> {
    if (this.storage.swap && !this.storage.deleteIf) {
      return;
    }
    const stored = await this.read(place);
    if (!stored) {
      return;
    }
    const { record } = stored;
    const now = this.clock();
    const check = this.resolveRetentionCheck(place, record, retention, now);
    if (!check.checkMinAge && !check.checkMaxTombstones) {
      return;
    }
    const plan = await planRetentionCompaction({
      storage: this.storage,
      paths: this.paths,
      place,
      record,
      retention,
      droppedPrefixes: readDroppedKeys(place.executionId, record, ''),
      additionPrefix: additionPrefix(place),
      now,
      checkMinAge: check.checkMinAge,
      checkMaxTombstones: check.checkMaxTombstones,
    });
    if (plan.ageBeforeMs === undefined && plan.excessBeforeRevision === undefined) {
      if ((record.heard ?? 0) >= record.revision) {
        this.retentionCache.set(check.cacheKey, {
          nextMinAgeAt:
            plan.nextMinAgeAt ??
            (check.sameDropState && !check.checkMinAge ? check.cachedNextMinAgeAt : undefined),
          lastDropRevision: check.lastDropRevision,
          compactedRevision: check.compactedRevision,
          leftoversCount: check.leftoversCount,
        });
      }
      return;
    }
    this.retentionCache.delete(check.cacheKey);
    if (plan.ageBeforeMs !== undefined) {
      await this.apply(place.executionId, record.parallel, {
        compact: {
          beforeRevision: record.heard ?? 0,
          beforeMs: plan.ageBeforeMs,
          maxKeys: RETENTION_BATCH_LIMIT,
          term,
        },
      });
    }
    if (plan.excessBeforeRevision !== undefined) {
      await this.apply(place.executionId, record.parallel, {
        compact: {
          beforeRevision: plan.excessBeforeRevision,
          maxKeys: RETENTION_BATCH_LIMIT,
          term,
        },
      });
    }
  }

  private async finishCompact(
    place: GraphPlace,
    previous: GraphRecord,
    pendingId: string | undefined,
  ): Promise<AppliedChange> {
    const carried = await this.carryOutWithStats(place, pendingId);
    const last = carried.record?.lastCompacted;
    const lastStats =
      last && last.id === pendingId
        ? {
            additions: last.additions,
            tombstones: last.tombstones,
            clearedMarks: last.clearedMarks,
            throughRevision: last.throughRevision,
          }
        : undefined;
    const stats =
      carried.compacted && carried.committed
        ? carried.compacted
        : carried.compacted && lastStats
          ? {
              additions: carried.compacted.additions + lastStats.additions,
              tombstones: carried.compacted.tombstones + lastStats.tombstones,
              clearedMarks: carried.compacted.clearedMarks + lastStats.clearedMarks,
              throughRevision: Math.max(
                carried.compacted.throughRevision,
                lastStats.throughRevision,
              ),
            }
          : (carried.compacted ??
            lastStats ?? {
              additions: 0,
              tombstones: 0,
              clearedMarks: 0,
              throughRevision: carried.record?.compactedRevision ?? previous.compactedRevision ?? 0,
            });
    const didWork =
      stats.additions > 0 ||
      stats.tombstones > 0 ||
      stats.clearedMarks > 0 ||
      stats.throughRevision > (previous.compactedRevision ?? 0);
    return {
      receipt: {
        status: didWork ? 'applied' : 'duplicate',
        compacted: stats,
      },
    };
  }

  /**
   * Makes a change to the graph with the id `parallel`. Resolves once it is stored, whoever
   * runs the graph.
   *
   * @throws GraphRefusal when it cannot be made.
   */
  apply(executionId: string, parallel: string, change: GraphChange): Promise<AppliedChange> {
    return this.exclusive(executionId, async () => {
      for (let tries = 0; tries < MAX_TRIES; tries += 1) {
        const stored = await this.find(executionId, parallel);
        const place = {
          executionId,
          graph: stored.record.graph,
        };
        if (stored.record.pending) {
          await this.carryOut(place);
          continue;
        }
        const planned = await this.plan(executionId, stored.record, change).catch(
          async (error: unknown) => {
            if (await this.isUnchanged(place, stored)) {
              throw error;
            }
            return 'changed' as const;
          },
        );
        if (planned === 'changed') {
          continue;
        }
        const { next, of, compacted: plannedCompacted } = planned;
        if (next && !(await this.replace(place, stored.raw, next))) {
          continue;
        }
        if (next && 'compact' in change) {
          return this.finishCompact(place, stored.record, next.pending?.id);
        }
        if (next) {
          await this.carryOut(place);
        }
        return {
          receipt: {
            status: next ? 'applied' : 'duplicate',
            ...(plannedCompacted && {
              compacted: plannedCompacted,
            }),
          },
          ...(of !== undefined && {
            decision: {
              of,
              isAgain: !next,
            },
          }),
        };
      }
      throw new Error(`Graph '${parallel}' kept changing.`);
    });
  }

  /** Where storage keeps the graphs of an execution, but for their paths. */
  async keysOf(executionId: string): Promise<string[]> {
    const found = await Promise.all(
      graphPrefixes(executionId).map((prefix) => this.storage.list(prefix)),
    );
    return found.flat();
  }

  /** Forgets every graph of the execution, which is over. */
  async clear(executionId: string): Promise<void> {
    this.dropRetentionCache(executionId);
    await this.exclusive(executionId, async () => {
      // First, and before the rest is listed: a process that carries out a change after that finds
      // the graph gone, and deletes what it made itself.
      const graphKeys = await this.storage.list(graphPrefix(executionId));
      await this.deleteAll(graphKeys);
      const remaining =
        graphKeys.length > 0
          ? await this.keysOf(executionId)
          : (
              await Promise.all(
                graphChildPrefixes(executionId).map((prefix) => this.storage.list(prefix)),
              )
            ).flat();
      await this.deleteAll(remaining);
    });
  }

  /**
   * Forgets every graph of the execution and all paths, for its turn to run from the top. `verify`
   * throws once another harness may have the turn: it is asked after each read of what is to go.
   */
  async restart(executionId: string, verify: () => Promise<void>): Promise<void> {
    this.dropRetentionCache(executionId);
    const isOurs = async (): Promise<boolean> => {
      await verify();
      return true;
    };
    await this.exclusive(executionId, async () => {
      // Again until nothing is left: a change to a graph can land until its record is gone.
      for (let tries = 0; tries < MAX_TRIES; tries += 1) {
        const cleared: boolean[] = [];
        // First, so that a process still carrying out a change finds the graph gone.
        for (const key of await this.keysOf(executionId)) {
          cleared.push(await this.clearKey(executionId, key, isOurs));
        }
        for (const { callId } of await this.paths.list(executionId)) {
          cleared.push(await this.paths.clearIf(executionId, callId, isOurs));
        }
        if (!cleared.includes(true)) {
          return;
        }
      }
      throw new Error(`The graphs of execution '${executionId}' kept changing.`);
    });
  }

  /**
   * Forgets paths that were dropped from the graph in `record`, unless it is not the current one
   * any more: the new graph of a turn that started over may have paths at the same places.
   * When a target includes a `nonce`, only a path with that exact `nonce` is cleared so a stale
   * drop can never destroy a newly reused path after compaction.
   */
  async clearPaths(
    executionId: string,
    record: GraphRecord,
    targets: ReadonlyArray<
      | string
      | {
          readonly callId: string;
          readonly nonce?: string;
        }
    >,
    mayWrite: MayWrite = always,
  ): Promise<void> {
    const place = {
      executionId,
      graph: record.graph,
    };
    const isAllowed = async (): Promise<boolean> => {
      const current = await this.read(place);
      return (
        current !== undefined && current.record.nonce === record.nonce && mayWrite(current.record)
      );
    };
    for (const target of targets) {
      const callId = typeof target === 'string' ? target : target.callId;
      const nonce = typeof target === 'string' ? undefined : target.nonce;
      await this.paths.clearIf(
        executionId,
        callId,
        async (path) => (nonce === undefined || path?.nonce === nonce) && (await isAllowed()),
      );
    }
  }

  /**
   * Conditionally deletes already-compacted ghost `PathRecord`s (resurrected by a crashed
   * `swap`-only worker) directly via `deleteConditional` without writing `cleared:` marks,
   * so pre-compaction `given` hashes can never leak back into storage.
   */
  async deleteCompactedGhosts(
    executionId: string,
    record: GraphRecord,
    ghosts: ReadonlyArray<{
      readonly callId: string;
      readonly nonce: string;
    }>,
    mayWrite: MayWrite = always,
    guard?: StorageGuard,
  ): Promise<void> {
    if (this.storage.swap && !this.storage.deleteIf) {
      await this.clearPaths(executionId, record, ghosts, mayWrite);
      return;
    }
    const place = {
      executionId,
      graph: record.graph,
    };
    const compacted = record.compactedRevision ?? 0;
    for (const { callId, nonce } of ghosts) {
      const current = await this.read(place);
      if (
        current === undefined ||
        current.record.nonce !== record.nonce ||
        !mayWrite(current.record)
      ) {
        return;
      }
      const key = `${pathPrefix(executionId)}${callId}`;
      const raw = await this.storage.get<unknown>(key);
      const parsed = MadeSchema.safeParse(raw).data;
      if (
        parsed &&
        !isOfEarlier(record, parsed) &&
        parsed.nonce === nonce &&
        parsed.addedRevision !== undefined &&
        parsed.addedRevision <= compacted
      ) {
        await deleteConditional({
          storage: this.storage,
          key,
          prev: raw,
          guard,
        });
      }
    }
  }

  /**
   * Deletes cleared `path:` marks for dropped `leftovers` once the active turn owns cleanup,
   * keeping `list("execution:<id>:path:")` strictly O(live paths). Any preserved `given`
   * hashes are moved under `execution:<id>:cleared:` via guarded CAS so they stay off the
   * live-path prefix and merge cleanly without clobbering earlier hashes.
   */
  async deleteClearedPaths(
    executionId: string,
    record: GraphRecord,
    callIds: ReadonlyArray<string>,
    mayWrite: MayWrite = always,
    guard?: StorageGuard,
  ): Promise<void> {
    const place = {
      executionId,
      graph: record.graph,
    };
    const isOurs = async (): Promise<boolean> => {
      const current = await this.read(place);
      return (
        current !== undefined && current.record.nonce === record.nonce && mayWrite(current.record)
      );
    };
    const prefix = pathPrefix(executionId);
    const targets = new Set(callIds);
    for (const key of await this.storage.list(prefix)) {
      const suffix = key.slice(prefix.length);
      if (callIds.some((callId) => isBeneath(suffix, callId))) {
        targets.add(suffix);
      }
    }
    for (const callId of targets) {
      await this.paths.deleteCleared(executionId, callId, isOurs, guard, async (raw) => {
        const given = GivenMarkSchema.safeParse(raw).data?.given;
        if (!given || given.length === 0) {
          return;
        }
        await changeStored(
          this.storage,
          clearedKey(executionId, callId),
          GivenMarkSchema,
          (existing) => ({
            given: [
              ...new Set([
                ...(existing?.given ?? []),
                ...given,
              ]),
            ].slice(0, MAX_EARLIER),
            writeId: crypto.randomUUID(),
            ...madeTo(record),
          }),
          undefined,
          guard,
          () => isOurs(),
        );
      });
    }
  }

  /** The execution's graphs that `accepts` says yes to by their place. */
  async recordsOf(
    executionId: string,
    accepts: (graph: string) => boolean,
  ): Promise<GraphRecord[]> {
    return (await this.list(executionId))
      .map(({ record }) => record)
      .filter(({ graph }) => accepts(graph));
  }

  /**
   * Forgets graphs that are over, and what their changes left, but not what a turn that started
   * over since has at the same places.
   */
  async forget(
    executionId: string,
    over: ReadonlyArray<GraphRecord>,
    mayWrite: MayWrite,
  ): Promise<void> {
    await this.exclusive(executionId, async () => {
      for (const record of over) {
        await this.forgetOne(executionId, record, mayWrite);
      }
    });
  }

  private async forgetOne(
    executionId: string,
    over: GraphRecord,
    mayWrite: MayWrite,
  ): Promise<void> {
    const { graph, nonce } = over;
    const prefix = `${executionId}:${graph}:${nonce ?? ''}:`;
    for (const key of this.retentionCache.keys()) {
      if (key.startsWith(prefix)) {
        this.retentionCache.delete(key);
      }
    }
    const place = {
      executionId,
      graph,
    };
    const isOurs = (record: GraphRecord | undefined): record is GraphRecord =>
      record?.nonce === nonce && mayWrite(record);
    // It takes no more changes, and those that no run acted on are noted.
    await this.change(place, (record) => (isOurs(record) ? ended(record) : undefined));
    // First, so that a process still carrying out a change of it finds it gone.
    await clearStored(this.storage, `${graphPrefix(executionId)}${graph}`, (raw) =>
      isOurs(GraphRecordSchema.safeParse(raw).data),
    );
    if (await this.isCurrent(place, over)) {
      // Another run has opened it since.
      return;
    }
    for (const key of [
      ...(await this.storage.list(additionPrefix(place))),
      ...(
        await Promise.all(
          readDroppedKeys(executionId, over, graph).map((key) => this.storage.list(`${key}[`)),
        )
      ).flat(),
      ...(await this.storage.list(`${clearedKey(executionId, graph)}[`)),
    ]) {
      await this.clearKey(executionId, key, (raw) => {
        const made = MadeSchema.safeParse(raw).data;
        return made !== undefined && !isOfEarlier(over, made);
      });
    }
  }

  /**
   * `clearStored`, but nothing stays where an earlier release looks for dropped paths: it would take
   * the mark for one. A late delete there costs nothing here, where `droppedKeys` has another key.
   */
  private async clearKey(
    executionId: string,
    key: string,
    isOurs: (raw: unknown) => boolean | Promise<boolean>,
  ): Promise<boolean> {
    if (key.startsWith(clearedPrefix(executionId))) {
      return clearStored(this.storage, key, {
        isOurs,
        leave: (raw) => {
          const given = GivenMarkSchema.safeParse(raw).data?.given;
          return (
            given && {
              given,
            }
          );
        },
      });
    }
    if (!key.startsWith(droppedKey(executionId, ''))) {
      return clearStored(this.storage, key, isOurs);
    }
    if (!(await isOurs(await this.storage.get<unknown>(key)))) {
      return false;
    }
    await this.storage.delete(key);
    return true;
  }

  //#region Making a change

  /** The one graph `parallel` names. */
  private async find(executionId: string, parallel: string): Promise<StoredGraph> {
    const named = (await this.list(executionId)).filter(
      ({ record }) => record.parallel === parallel,
    );
    // One that a loop ran before, whose process died as it ended, may have left its record. It
    // was closed, or it would not have ended.
    const open = named.filter(({ record }) => !record.closed);
    const [found, ...others] = open.length > 0 ? open : named.slice(-1);
    if (found && others.length > 0) {
      throw new GraphRefusal('invalid', `${others.length + 1} open graphs have this id`);
    }
    if (found) {
      return found;
    }
    const isFixed = (await this.paths.list(executionId)).some((path) => path.parallel === parallel);
    throw new GraphRefusal(
      'not_open',
      isFixed
        ? "it takes no additions: its node does not say 'open'"
        : 'the thread has no open graph with this id',
    );
  }

  /** The graph's record with `change` in it, if that changes anything. */
  private plan(
    executionId: string,
    record: GraphRecord,
    change: GraphChange,
  ): Promise<PlannedChange> {
    if ('add' in change) {
      return this.planAddition(executionId, record, change.add);
    }
    if ('drop' in change) {
      return this.planDrop(executionId, record, change.drop);
    }
    if ('compact' in change) {
      return Promise.resolve(this.planCompact(record, change.compact));
    }
    return Promise.resolve({
      of: changeName(record, 'closed'),
      ...(!record.closed && {
        next: {
          ...record,
          revision: record.revision + 1,
          unnamed: [
            ...(record.unnamed ?? []),
            record.revision + 1,
          ],
          closed: true,
          isNews: true,
        },
      }),
    });
  }

  private async planAddition(
    executionId: string,
    record: GraphRecord,
    {
      key,
      hash,
      nodes,
    }: Extract<
      GraphChange,
      {
        add: unknown;
      }
    >['add'],
  ): Promise<PlannedChange> {
    const place = {
      executionId,
      graph: record.graph,
    };
    const stored = AdditionSchema.safeParse(
      await this.storage.get<unknown>(await additionKey(place, key)),
    ).data;
    const earlier =
      stored && !isOfEarlier(record, stored) && !isCompactedRevision(record, stored.revision)
        ? stored
        : undefined;
    if (earlier && earlier.hash !== hash) {
      throw new GraphRefusal('key_reused', `the key '${key}' was used for another addition`);
    }
    if (earlier) {
      // One that an earlier release made does not say.
      return earlier.revision === undefined
        ? {}
        : {
            of: changeName(record, earlier.revision),
          };
    }
    if (record.closed) {
      throw new GraphRefusal('closed', 'the graph was closed');
    }
    const added = nodes();
    checkTogether(added);
    const id = crypto.randomUUID();
    const paths: AddedPath[] = [];
    for (const [offset, node] of added.entries()) {
      const callId = `${record.graph}${pathSegment(node.id)}`;
      await this.assertFree(executionId, record, callId, node.id);
      const gone = await this.goneAmong(executionId, record, node, added);
      paths.push({
        callId,
        id: node.id,
        dependsOn: [
          ...(node.dependsOn ?? []),
        ],
        ...(gone.length > 0 && {
          gone,
        }),
        index: record.next + offset,
        nonce: id,
        node,
      });
    }
    await this.assertStorable(executionId, [
      ...paths.map(({ callId }) => callId),
      // As long as what the key of the addition ends with.
      `${record.graph}[${'0'.repeat(64)}]`,
    ]);
    return {
      of: changeName(record, record.revision + 1),
      next: {
        ...record,
        next: record.next + paths.length,
        pending: {
          id,
          add: {
            key,
            hash,
            paths,
          },
        },
      },
    };
  }

  /**
   * A change that is made has to be carried out before any other, so storage must take each of
   * its keys. File storage does not take a long one: tries one that is as long as the longest.
   *
   * @throws GraphRefusal when storage takes other keys, but not that one.
   */
  private async assertStorable(executionId: string, places: ReadonlyArray<string>): Promise<void> {
    const size = (place: string): number => encodeURIComponent(place).length;
    const tryLongest = async (): Promise<unknown> => {
      try {
        const longest = places.reduce((a, b) => (size(b) > size(a) ? b : a));
        await this.tryKey(trialKey(executionId, longest));
        return undefined;
      } catch (error) {
        return error;
      }
    };
    if ((await tryLongest()) === undefined) {
      return;
    }
    // Is it the key, or did storage just fail?
    await this.tryKey(trialKey(executionId, ''));
    const problem = await tryLongest();
    if (problem !== undefined) {
      const why = problem instanceof Error ? problem.message : String(problem);
      throw new GraphRefusal(
        'invalid',
        `storage cannot hold the records of the added paths, whose ids may be too long: ${why}`,
      );
    }
  }

  private async tryKey(key: string): Promise<void> {
    await this.storage.set(key, true);
    await this.storage.delete(key);
  }

  private async assertFree(
    executionId: string,
    record: GraphRecord,
    callId: string,
    id: string,
  ): Promise<void> {
    if (await this.droppedFrom(executionId, record, callId)) {
      throw new GraphRefusal('id_used', `the path '${id}' has run and was dropped`);
    }
    if (await this.pathOf(executionId, record, callId)) {
      throw new GraphRefusal('id_used', `the graph has a path '${id}'`);
    }
  }

  /** What is stored of the dropped path, if it was dropped from this record of the graph. */
  private async droppedFrom(
    executionId: string,
    record: GraphRecord,
    callId: string,
  ): Promise<DroppedPath | undefined> {
    for (const key of readDroppedKeys(executionId, record, callId)) {
      const dropped = DroppedSchema.safeParse(await this.storage.get<unknown>(key)).data;
      if (
        dropped &&
        !isOfEarlier(record, dropped) &&
        !isDroppedCompacted(record, callId, dropped)
      ) {
        return dropped;
      }
    }
    return undefined;
  }

  /** The path, if this record of the graph has it. */
  private async pathOf(
    executionId: string,
    record: GraphRecord,
    callId: string,
  ): Promise<PathRecord | undefined> {
    const path = await this.paths.load(executionId, callId);
    return path && !isOfEarlier(record, path) && !isCompactedRevision(record, path.addedRevision)
      ? path
      : undefined;
  }

  /** Those paths `node` depends on that completed and were dropped: they count as satisfied. */
  private async goneAmong(
    executionId: string,
    record: GraphRecord,
    { id, dependsOn }: NodeToAdd,
    added: ReadonlyArray<NodeToAdd>,
  ): Promise<string[]> {
    const gone: string[] = [];
    for (const dependency of dependsOn ?? []) {
      if (added.some((other) => other.id === dependency)) {
        continue;
      }
      const callId = `${record.graph}${pathSegment(dependency)}`;
      const dropped = await this.droppedFrom(executionId, record, callId);
      if (dropped?.isDone) {
        gone.push(dependency);
        continue;
      }
      if (dropped) {
        throw new GraphRefusal(
          'invalid',
          `path '${id}' depends on '${dependency}', which never completed and was dropped`,
        );
      }
      if (!(await this.pathOf(executionId, record, callId))) {
        throw new GraphRefusal(
          'invalid',
          `path '${id}' depends on '${dependency}', which the graph does not have`,
        );
      }
    }
    return gone;
  }

  private async planDrop(
    executionId: string,
    record: GraphRecord,
    ids: ReadonlyArray<string>,
  ): Promise<PlannedChange> {
    const rawSiblings = (await this.paths.list(executionId)).filter(
      (path) =>
        path.graph === record.graph &&
        !isOfEarlier(record, path) &&
        !isCompactedRevision(record, path.addedRevision),
    );
    const noncesByCallId = new Map(
      rawSiblings.map((path) => [
        path.callId,
        path.nonce,
      ]),
    );
    const goneByCallId = new Map(
      rawSiblings.map((path) => [
        path.callId,
        path.gone,
      ]),
    );
    const siblings = describePaths(rawSiblings);
    const drop: NonNullable<Operation['drop']> = [];
    for (const id of new Set(ids)) {
      const callId = `${record.graph}${pathSegment(id)}`;
      if (await this.droppedFrom(executionId, record, callId)) {
        continue;
      }
      const path = siblings.find((sibling) => sibling.callId === callId);
      if (!path) {
        throw new GraphRefusal('invalid', `the graph has no path '${id}'`);
      }
      if (!ENDED.has(path.status)) {
        throw new GraphRefusal('in_use', `the path '${id}' has not ended: it is ${path.status}`);
      }
      // A path that ended is replayed on the outputs it was given, so it needs them as well.
      // Exclude dependencies already satisfied by an earlier dropped+compacted generation (`gone`).
      const dependent = siblings.find(
        (sibling) =>
          sibling.dependsOn.includes(id) &&
          !goneByCallId.get(sibling.callId)?.includes(id) &&
          !ids.includes(sibling.id),
      );
      if (dependent) {
        throw new GraphRefusal('in_use', `the path '${dependent.id}' depends on '${id}'`);
      }
      drop.push({
        callId,
        isDone: path.status === 'done',
        nonce: noncesByCallId.get(callId),
      });
    }
    return drop.length === 0
      ? {}
      : {
          next: {
            ...record,
            pending: {
              id: crypto.randomUUID(),
              drop,
            },
          },
        };
  }

  private planCompact(
    record: GraphRecord,
    {
      beforeRevision,
      beforeMs,
      maxKeys,
      term,
    }: Extract<
      GraphChange,
      {
        compact: unknown;
      }
    >['compact'],
  ): PlannedChange {
    const heard = record.heard ?? 0;
    const prevCompacted = record.compactedRevision ?? 0;
    const throughRevision = beforeRevision === undefined ? heard : Math.min(beforeRevision, heard);
    if ((this.storage.swap && !this.storage.deleteIf) || throughRevision <= prevCompacted) {
      return {
        compacted: {
          additions: 0,
          tombstones: 0,
          clearedMarks: 0,
          throughRevision: prevCompacted,
        },
      };
    }
    const nextCompactedTerm = Math.max(record.compactedTerm ?? 0, record.term ?? 0, term ?? 0);
    return {
      next: {
        ...record,
        ...(nextCompactedTerm > 0 && {
          compactedTerm: nextCompactedTerm,
        }),
        pending: {
          id: crypto.randomUUID(),
          compact: {
            throughRevision,
            ...(beforeMs !== undefined && {
              beforeMs,
            }),
            ...(maxKeys !== undefined && {
              maxKeys,
            }),
          },
        },
      },
    };
  }

  //#endregion

  //#region Carrying a change out

  /** Carries out the change in the graph's record, if there is one, and resolves the record. */
  private async carryOut(place: GraphPlace): Promise<GraphRecord | undefined> {
    return (await this.carryOutWithStats(place)).record;
  }

  private async carryOutWithStats(
    place: GraphPlace,
    expectedPendingId?: string,
  ): Promise<{
    readonly record: GraphRecord | undefined;
    readonly compacted?: CompactionStats;
    readonly committed?: boolean;
  }> {
    let localCompacted: CompactionStats | undefined;
    for (let tries = 0; tries < MAX_TRIES; tries += 1) {
      const stored = await this.read(place);
      if (!stored?.record.pending) {
        return {
          record: stored?.record,
          ...(localCompacted && {
            compacted: localCompacted,
          }),
          committed: false,
        };
      }
      const { pending } = stored.record;
      if (expectedPendingId !== undefined && pending.id !== expectedPendingId) {
        return {
          record: stored.record,
          ...(localCompacted && {
            compacted: localCompacted,
          }),
          committed: false,
        };
      }
      await this.addPaths(place, stored.record, pending);
      await this.dropPaths(place, stored.record, pending);
      const compacted = pending.compact
        ? await runCompactionSweep({
            storage: this.storage,
            paths: this.paths,
            place,
            record: stored.record,
            op: pending.compact,
            droppedPrefixes: readDroppedKeys(place.executionId, stored.record, ''),
            additionPrefix: additionPrefix(place),
            guard: this.pendingGuard(place, pending.id),
            isPending: () => this.isPending(place, pending.id),
          })
        : undefined;
      if (compacted && (expectedPendingId === undefined || pending.id === expectedPendingId)) {
        localCompacted = localCompacted
          ? {
              additions: localCompacted.additions + compacted.additions,
              tombstones: localCompacted.tombstones + compacted.tombstones,
              clearedMarks: localCompacted.clearedMarks + compacted.clearedMarks,
              throughRevision: Math.max(localCompacted.throughRevision, compacted.throughRevision),
            }
          : compacted;
      }
      const next = carriedOut(stored.record, compacted);
      if (await this.replace(place, stored.raw, next)) {
        return {
          record: next,
          ...(localCompacted && {
            compacted: localCompacted,
          }),
          committed: true,
        };
      }
      await this.removeStrays(place, stored.record);
    }
    throw new Error(`Graph '${place.graph}' kept changing.`);
  }

  private pendingGuard(place: GraphPlace, pendingId: string): StorageGuard {
    return {
      key: `${graphPrefix(place.executionId)}${place.graph}`,
      check: (raw) => GraphRecordSchema.safeParse(raw).data?.pending?.id === pendingId,
    };
  }

  private async isPending(place: GraphPlace, pendingId: string): Promise<boolean> {
    const current = await this.read(place);
    return current?.record.pending?.id === pendingId;
  }

  private async addPaths(
    place: GraphPlace,
    record: GraphRecord,
    { add }: Operation,
  ): Promise<void> {
    if (!add) {
      return;
    }
    for (const path of add.paths) {
      const cleared = GivenMarkSchema.safeParse(
        await this.storage.get<unknown>(clearedKey(place.executionId, path.callId)),
      ).data;
      await this.make(
        place,
        record,
        `${pathPrefix(place.executionId)}${path.callId}`,
        pathRecordOf(record, path, cleared?.given),
      );
    }
    await this.make(place, record, await additionKey(place, add.key), {
      hash: add.hash,
      revision: record.revision + 1,
      at: this.clock(),
      ...madeTo(record),
    });
  }

  private isLiveMadeValue(record: GraphRecord, made: z.infer<typeof MadeSchema>): boolean {
    const isStaleCompacted =
      !made.isDeclared &&
      (isCompactedRevision(record, made.revision) ||
        isCompactedRevision(record, made.addedRevision));
    return !isOfEarlier(record, made) && !isStaleCompacted;
  }

  private async tryWriteMade(opts: {
    place: GraphPlace;
    pendingId: string | undefined;
    key: string;
    raw: unknown;
    value: unknown;
  }): Promise<'done' | 'retry'> {
    const { place, pendingId, key, raw, value } = opts;
    if (pendingId !== undefined && this.storage.swapGuarded) {
      if (
        await this.storage.swapGuarded({
          key,
          prev: raw,
          next: value,
          guard: this.pendingGuard(place, pendingId),
        })
      ) {
        return 'done';
      }
      return (await this.isPending(place, pendingId)) ? 'retry' : 'done';
    }
    if (pendingId !== undefined && !(await this.isPending(place, pendingId))) {
      return 'done';
    }
    if (!this.storage.swap) {
      await this.storage.set(key, value);
      return 'done';
    }
    return (await this.storage.swap(key, raw, value)) ? 'done' : 'retry';
  }

  /**
   * Writes a part of the change in `record`, unless it is there. Guarded against `record.pending.id`
   * so a stalled worker can never resurrect keys after the change completed and was compacted.
   */
  private async make(
    place: GraphPlace,
    record: GraphRecord,
    key: string,
    value: unknown,
  ): Promise<void> {
    const pendingId = record.pending?.id;
    for (let tries = 0; tries < MAX_TRIES; tries += 1) {
      const raw = await this.storage.get<unknown>(key);
      const made = isNoRecord(raw) ? undefined : MadeSchema.safeParse(raw).data;
      if (made && (this.isLiveMadeValue(record, made) || !(await this.isCurrent(place, record)))) {
        return;
      }
      if (
        (await this.tryWriteMade({
          place,
          pendingId,
          key,
          raw,
          value,
        })) === 'done'
      ) {
        return;
      }
    }
    throw new Error(`The record '${key}' kept changing.`);
  }

  private async dropPaths(
    place: GraphPlace,
    record: GraphRecord,
    { drop = [] }: Operation,
  ): Promise<void> {
    const { executionId } = place;
    const at = this.clock();
    const revision = record.revision + 1;
    const declaredSet = new Set(record.declared ?? []);
    for (const { callId, isDone } of drop) {
      // First, so that the path's id is never free.
      for (const key of writeDroppedKeys(executionId, record, callId)) {
        await this.make(place, record, key, {
          isDone,
          revision,
          at,
          ...(declaredSet.has(callId) && {
            isDeclared: true,
          }),
          ...madeTo(record),
        });
      }
    }
    await this.clearPaths(executionId, record, drop);
  }

  private async removeStrayPath(opts: {
    executionId: string;
    record: GraphRecord;
    liveCurrent: GraphRecord | undefined;
    isCompacted: boolean;
    callId: string;
    nonce: string;
  }): Promise<void> {
    const { executionId, record, liveCurrent, isCompacted, callId, nonce } = opts;
    const isOver = liveCurrent === undefined;
    const isDropped =
      liveCurrent !== undefined &&
      (await this.droppedFrom(executionId, liveCurrent, callId)) !== undefined;
    const isDrainedDrop = isDropped && !liveCurrent.leftovers?.includes(callId);
    if ((isCompacted || isDrainedDrop) && (!this.storage.swap || this.storage.deleteIf)) {
      const key = `${pathPrefix(executionId)}${callId}`;
      const raw = await this.storage.get<unknown>(key);
      const parsed = MadeSchema.safeParse(raw).data;
      if (parsed && !isOfEarlier(record, parsed) && parsed.nonce === nonce) {
        await deleteConditional({
          storage: this.storage,
          key,
          prev: raw,
        });
      }
      return;
    }
    if (isOver || isCompacted || isDropped) {
      await this.paths.clearIf(executionId, callId, (path) => path?.nonce === nonce);
    }
  }

  /**
   * Another process carried the change in `record` out as this one did. If it was long ago, the
   * paths may have run and been dropped (or compacted) since, or the graph may be over: what this
   * one then made is cleared again.
   */
  private async removeStrays(place: GraphPlace, record: GraphRecord): Promise<void> {
    const { executionId } = place;
    const current = (await this.read(place))?.record;
    if (current?.pending && current.pending.id === record.pending?.id) {
      return;
    }
    const isOver = current?.nonce !== record.nonce || current === undefined;
    const liveCurrent = isOver ? undefined : current;
    const targetRevision = record.revision + 1;
    const isCompacted =
      liveCurrent !== undefined && (liveCurrent.compactedRevision ?? 0) >= targetRevision;
    const { add, drop } = record.pending ?? {};
    const paths = add?.paths ?? [];
    for (const { callId, nonce } of paths) {
      await this.removeStrayPath({
        executionId,
        record,
        liveCurrent,
        isCompacted,
        callId,
        nonce,
      });
    }
    if (isCompacted && liveCurrent !== undefined) {
      await this.removeCompactedStrays(place, record, liveCurrent, targetRevision);
      return;
    }
    if (!isOver || (await this.hasKey(place))) {
      return;
    }
    await this.deleteAll([
      ...paths.map(({ callId }) => `${pathPrefix(executionId)}${callId}`),
      ...(add
        ? [
            await additionKey(place, add.key),
          ]
        : []),
      ...(drop ?? []).flatMap(({ callId }) => readDroppedKeys(executionId, record, callId)),
    ]);
  }

  /** Conditionally deletes stray addition/tombstone keys resurrected by a slow worker after compaction. */
  private async removeCompactedStrays(
    place: GraphPlace,
    record: GraphRecord,
    current: GraphRecord,
    targetRevision: number,
  ): Promise<void> {
    const { executionId } = place;
    const { add, drop } = record.pending ?? {};
    const declaredSet = new Set([
      ...(record.declared ?? []),
      ...(current.declared ?? []),
    ]);
    if (add) {
      const key = await additionKey(place, add.key);
      const raw = await this.storage.get<unknown>(key);
      const parsed = AdditionSchema.safeParse(raw).data;
      if (
        parsed &&
        !isOfEarlier(record, parsed) &&
        parsed.revision === targetRevision &&
        parsed.hash === add.hash
      ) {
        await deleteConditional({
          storage: this.storage,
          key,
          prev: raw,
        });
      }
    }
    for (const { callId } of drop ?? []) {
      if (declaredSet.has(callId)) {
        continue;
      }
      for (const key of readDroppedKeys(executionId, record, callId)) {
        const raw = await this.storage.get<unknown>(key);
        const parsed = DroppedSchema.safeParse(raw).data;
        if (
          parsed &&
          !isOfEarlier(record, parsed) &&
          !parsed.isDeclared &&
          parsed.revision === targetRevision
        ) {
          await deleteConditional({
            storage: this.storage,
            key,
            prev: raw,
          });
        }
      }
    }
  }

  /**
   * Whether anything is at the graph's key. A record that is cleared leaves its key there, so that
   * it is there until the execution is over, and is then the first to go.
   */
  private async hasKey({ executionId, graph }: GraphPlace): Promise<boolean> {
    const raw = await this.storage.get<unknown>(`${graphPrefix(executionId)}${graph}`);
    return raw !== null && raw !== undefined;
  }

  //#endregion

  //#region Storage

  private async list(executionId: string): Promise<StoredGraph[]> {
    const prefix = graphPrefix(executionId);
    const stored = await Promise.all(
      (await this.storage.list(prefix)).map((key) =>
        this.read({
          executionId,
          graph: key.slice(prefix.length),
        }),
      ),
    );
    return stored.filter((graph) => graph !== undefined);
  }

  private async read({ executionId, graph }: GraphPlace): Promise<StoredGraph | undefined> {
    const raw = await this.storage.get<unknown>(`${graphPrefix(executionId)}${graph}`);
    const record = GraphRecordSchema.safeParse(raw).data;
    return (
      record && {
        raw,
        record,
      }
    );
  }

  /** Whether the graph still has this record, however it changed: the turn did not start over since. */
  private async isCurrent(place: GraphPlace, { nonce }: GraphRecord): Promise<boolean> {
    const current = await this.read(place);
    return current !== undefined && current.record.nonce === nonce;
  }

  private async isUnchanged(place: GraphPlace, { raw }: StoredGraph): Promise<boolean> {
    return JSON.stringify((await this.read(place))?.raw) === JSON.stringify(raw);
  }

  private change(
    { executionId, graph }: GraphPlace,
    next: (record: GraphRecord | undefined) => GraphRecord | undefined,
    guard?: StorageGuard,
  ): Promise<GraphRecord | undefined> {
    return changeStored(
      this.storage,
      `${graphPrefix(executionId)}${graph}`,
      GraphRecordSchema,
      next,
      async (record, changed) => {
        const left = new Set(untakenOf(changed));
        const taking = record ? untakenOf(record).filter((name) => !left.has(name)) : [];
        if (taking.length > 0) {
          await this.onTaking(executionId, taking);
        }
      },
      guard,
    );
  }

  /** Writes `next` if storage still holds `raw`. */
  private async replace(
    { executionId, graph }: GraphPlace,
    raw: unknown,
    next: GraphRecord,
  ): Promise<boolean> {
    const key = `${graphPrefix(executionId)}${graph}`;
    if (this.storage.swap) {
      return this.storage.swap(key, raw, next);
    }
    await this.storage.set(key, next);
    return true;
  }

  private async deleteAll(keys: ReadonlyArray<string>): Promise<void> {
    await Promise.all(keys.map((key) => this.storage.delete(key)));
  }

  private dropRetentionCache(executionId: string): void {
    const prefix = `${executionId}:`;
    for (const key of this.retentionCache.keys()) {
      if (key.startsWith(prefix)) {
        this.retentionCache.delete(key);
      }
    }
  }

  /** One change at a time in this process: without `swap`, nothing else keeps two apart. */
  private exclusive<T>(executionId: string, work: () => Promise<T>): Promise<T> {
    return this.queue.run(executionId, work);
  }

  //#endregion
}

//#endregion
