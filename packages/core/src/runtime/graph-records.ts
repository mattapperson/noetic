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

import type { PathsReceipt, PathsRefusal, StorageAdapter } from '@noetic-tools/types';
import { pathDependencyProblem } from '@noetic-tools/types';
import { z } from 'zod';
import { jsonDigest } from '../util/json';
import { KeyedQueue } from './keyed-queue';
import type { AcceptedDecision, OnTaking, PathRecord, PathRecords } from './path-records';
import { describePaths, pathPrefix, pathSegment } from './path-records';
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
      }),
    )
    .optional(),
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
  /** The lease term of the run that last opened or wrote it: an earlier holder leaves it alone. */
  term: z.number().optional(),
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
  graphNonce: z.string().optional(),
});

const DroppedSchema = z.object({
  isDone: z.boolean(),
  graphNonce: z.string().optional(),
});

/** What a change made says which record of the graph it was made to; one of an earlier release does not. */
const MadeSchema = z.object({
  graphNonce: z.string().optional(),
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
 * Where earlier releases keep that a path was dropped, and look for it: they go by the key alone.
 * It is written for them, and what they wrote there counts here.
 */
const droppedKey = (executionId: string, callId: string): string =>
  `execution:${executionId}:dropped:${callId}`;

const goneKey = (executionId: string, graph: Pick<GraphRecord, 'nonce'>): string =>
  `execution:${executionId}:gone:${graph.nonce}:`;

/**
 * Where it says that a path was dropped. The key names the record of the graph, so nothing has to
 * be cleared there for the graph of a turn that starts over, and no late delete can take it away.
 */
const droppedKeys = (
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

/** What is stored of the graphs of an execution, but for their paths. */
const graphPrefixes = (executionId: string): string[] => [
  graphPrefix(executionId),
  `execution:${executionId}:addition:`,
  droppedKey(executionId, ''),
  `execution:${executionId}:gone:`,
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

function pathRecordOf(graph: GraphRecord, path: AddedPath): PathRecord {
  return {
    ...path,
    ...madeTo(graph),
    graph: graph.graph,
    parallel: graph.parallel,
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
      .filter((made) => !unnamed.includes(made) && !(pending?.drop && made > revision))
      .map((made) => changeName(record, made)),
    ...(isNews && closed
      ? [
          changeName(record, 'closed'),
        ]
      : []),
  ];
}

/** `record` once `pending` has been carried out. */
function carriedOut({ pending, ...record }: GraphRecord): GraphRecord {
  const dropped = pending?.drop?.map(({ callId }) => callId) ?? [];
  return {
    ...record,
    revision: record.revision + 1,
    // Only the running turn deletes what is left of a dropped path, whenever it next runs.
    ...(dropped.length > 0 && {
      leftovers: [
        ...(record.leftovers ?? []),
        ...dropped,
      ],
    }),
    ...(pending?.add
      ? {
          isNews: true,
        }
      : {
          unnamed: [
            ...(record.unnamed ?? []),
            record.revision + 1,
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

  constructor(
    private readonly storage: StorageAdapter,
    private readonly paths: PathRecords,
    private readonly onTaking: OnTaking,
  ) {}

  /** The graph starts, or goes on: its record as an earlier run left it, or a new one. */
  open(
    executionId: string,
    start: Pick<GraphRecord, 'graph' | 'parallel' | 'inputHash' | 'next' | 'term' | 'threadId'>,
    mayWrite: MayWrite = always,
  ): Promise<GraphRecord> {
    const place = {
      executionId,
      graph: start.graph,
    };
    return this.exclusive(executionId, async () => {
      await this.change(place, (record) => {
        if (!mayWrite(record)) {
          return undefined;
        }
        if (!record) {
          return {
            ...start,
            nonce: crypto.randomUUID(),
            revision: 0,
          };
        }
        // A later release may declare more paths, and give one that was added a place among them.
        const next = Math.max(record.next, start.next);
        const { inputHash, term = record.term, threadId = record.threadId } = start;
        return record.inputHash === inputHash &&
          record.next === next &&
          record.term === term &&
          record.threadId === threadId
          ? undefined
          : {
              ...record,
              inputHash,
              next,
              term,
              threadId,
            };
      });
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
  ): Promise<void> {
    const place = {
      executionId,
      graph,
    };
    await this.exclusive(executionId, () =>
      this.change(place, (record) => {
        if (!record || !mayWrite(record) || (!record.isNews && !record.leftovers)) {
          return undefined;
        }
        const { isNews, heard = 0, leftovers: left, unnamed = [], ...rest } = record;
        const remaining = left?.filter((callId) => !leftovers?.includes(callId)) ?? [];
        return {
          ...rest,
          heard: isNews ? Math.max(heard, revision) : heard,
          unnamed: unnamed.filter((made) => made > (isNews ? revision : heard)),
          ...(isNews &&
            record.revision !== revision && {
              isNews,
            }),
          ...(remaining.length > 0 && {
            leftovers: remaining,
          }),
        };
      }),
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
      droppedKeys(executionId, current.record, '').map(async (prefix) =>
        (await this.storage.list(`${prefix}${graph}[`)).map((key) => key.slice(prefix.length)),
      ),
    );
    const callIds = [
      ...new Set(listed.flat()),
    ];
    const found = await Promise.all(
      callIds.map((callId) => this.droppedFrom(executionId, current.record, callId)),
    );
    return new Set(callIds.filter((_callId, index) => found[index]));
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
            // Refused on records that another process was changing: it may have made this change.
            if (await this.isUnchanged(place, stored)) {
              throw error;
            }
            return 'changed' as const;
          },
        );
        if (planned === 'changed') {
          continue;
        }
        const { next, of } = planned;
        if (next && !(await this.replace(place, stored.raw, next))) {
          continue;
        }
        if (next) {
          await this.carryOut(place);
        }
        return {
          receipt: {
            status: next ? 'applied' : 'duplicate',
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
    await this.exclusive(executionId, async () => {
      // First, and before the rest is listed: a process that carries out a change after that finds
      // the graph gone, and deletes what it made itself.
      await this.deleteAll(await this.storage.list(graphPrefix(executionId)));
      await this.deleteAll(await this.keysOf(executionId));
    });
  }

  /**
   * Forgets every graph of the execution and all paths, for its turn to run from the top. `verify`
   * throws once another harness may have the turn: it is asked after each read of what is to go.
   */
  async restart(executionId: string, verify: () => Promise<void>): Promise<void> {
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
   */
  async clearPaths(
    executionId: string,
    record: GraphRecord,
    callIds: ReadonlyArray<string>,
  ): Promise<void> {
    const place = {
      executionId,
      graph: record.graph,
    };
    for (const callId of callIds) {
      await this.paths.clearIf(executionId, callId, () => this.isCurrent(place, record));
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
          droppedKeys(executionId, over, graph).map((key) => this.storage.list(`${key}[`)),
        )
      ).flat(),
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
    const earlier = stored && !isOfEarlier(record, stored) ? stored : undefined;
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
    for (const key of droppedKeys(executionId, record, callId)) {
      const dropped = DroppedSchema.safeParse(await this.storage.get<unknown>(key)).data;
      if (dropped && !isOfEarlier(record, dropped)) {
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
    return path && !isOfEarlier(record, path) ? path : undefined;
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
    const siblings = describePaths(
      (await this.paths.list(executionId)).filter(
        (path) => path.graph === record.graph && !isOfEarlier(record, path),
      ),
    );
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
      const dependent = siblings.find(
        (sibling) => sibling.dependsOn.includes(id) && !ids.includes(sibling.id),
      );
      if (dependent) {
        throw new GraphRefusal('in_use', `the path '${dependent.id}' depends on '${id}'`);
      }
      drop.push({
        callId,
        isDone: path.status === 'done',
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

  //#endregion

  //#region Carrying a change out

  /** Carries out the change in the graph's record, if there is one, and resolves the record. */
  private async carryOut(place: GraphPlace): Promise<GraphRecord | undefined> {
    for (let tries = 0; tries < MAX_TRIES; tries += 1) {
      const stored = await this.read(place);
      if (!stored?.record.pending) {
        return stored?.record;
      }
      const { pending } = stored.record;
      await this.addPaths(place, stored.record, pending);
      await this.dropPaths(place, stored.record, pending);
      const next = carriedOut(stored.record);
      if (await this.replace(place, stored.raw, next)) {
        return next;
      }
      await this.removeStrays(place, stored.record);
    }
    throw new Error(`Graph '${place.graph}' kept changing.`);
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
      await this.make(
        place,
        record,
        `${pathPrefix(place.executionId)}${path.callId}`,
        pathRecordOf(record, path),
      );
    }
    await this.make(place, record, await additionKey(place, add.key), {
      hash: add.hash,
      revision: record.revision + 1,
      ...madeTo(record),
    });
  }

  /**
   * Writes a part of the change in `record`, unless it is there. One of an earlier record of the
   * graph is written over, but only while `record` is the current one: a process that was slow
   * must not undo what was made since.
   */
  private async make(
    place: GraphPlace,
    record: GraphRecord,
    key: string,
    value: unknown,
  ): Promise<void> {
    for (let tries = 0; tries < MAX_TRIES; tries += 1) {
      const raw = await this.storage.get<unknown>(key);
      const made = isNoRecord(raw) ? undefined : MadeSchema.safeParse(raw).data;
      if (made && !isOfEarlier(record, made)) {
        return;
      }
      if (made && !(await this.isCurrent(place, record))) {
        return;
      }
      if (!this.storage.swap) {
        await this.storage.set(key, value);
        return;
      }
      if (await this.storage.swap(key, raw, value)) {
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
    for (const { callId, isDone } of drop) {
      // First, so that the path's id is never free.
      for (const key of droppedKeys(executionId, record, callId)) {
        await this.make(place, record, key, {
          isDone,
          ...madeTo(record),
        });
      }
    }
    await this.clearPaths(
      executionId,
      record,
      drop.map(({ callId }) => callId),
    );
  }

  /**
   * Another process carried the change in `record` out as this one did. If it was long ago, the
   * paths may have run and been dropped since, or the graph may be over: what this one then made
   * is cleared again.
   */
  private async removeStrays(place: GraphPlace, record: GraphRecord): Promise<void> {
    const { executionId } = place;
    const current = (await this.read(place))?.record;
    if (current?.pending && current.pending.id === record.pending?.id) {
      return;
    }
    const isOver = current?.nonce !== record.nonce || current === undefined;
    const { add, drop } = record.pending ?? {};
    const paths = add?.paths ?? [];
    for (const { callId, nonce } of paths) {
      if (isOver || (await this.droppedFrom(executionId, current, callId))) {
        // The path that this change made, and no other that is there by now.
        await this.paths.clearIf(executionId, callId, (path) => path?.nonce === nonce);
      }
    }
    // A key or a mark of a graph that is over does not count, and goes with its execution. After
    // that nothing else deletes it, and nothing new is written there.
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
      ...(drop ?? []).flatMap(({ callId }) => droppedKeys(executionId, record, callId)),
    ]);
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

  /** One change at a time in this process: without `swap`, nothing else keeps two apart. */
  private exclusive<T>(executionId: string, work: () => Promise<T>): Promise<T> {
    return this.queue.run(executionId, work);
  }

  //#endregion
}

//#endregion
