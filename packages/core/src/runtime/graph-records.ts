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

import type { StorageAdapter } from '@noetic-tools/context';
import type { PathsReceipt, PathsRefusal } from '@noetic-tools/types';
import { pathDependencyProblem } from '@noetic-tools/types';
import { z } from 'zod';
import { jsonDigest } from '../util/json';
import { KeyedQueue } from './keyed-queue';
import type { PathRecord, PathRecords } from './path-records';
import { describePaths, pathSegment } from './path-records';
import { changeStored } from './stored-record';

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
  /** Paths that were dropped, by `callId`, whose results the turn has yet to delete. */
  leftovers: z.array(z.string()).optional(),
});

/** @internal An open graph that takes additions, as stored. */
export type GraphRecord = z.infer<typeof GraphRecordShape>;

/** Keeps fields that a later release put on the record. */
const GraphRecordSchema: z.ZodType<GraphRecord> = GraphRecordShape.loose();

const AdditionSchema = z.object({
  hash: z.string(),
});

const DroppedSchema = z.object({
  isDone: z.boolean(),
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

/** A graph within an execution. */
interface GraphPlace {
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

const droppedKey = (executionId: string, callId: string): string =>
  `execution:${executionId}:dropped:${callId}`;

/** As long as any key that has a `callId` in it. */
const trialKey = (executionId: string, callId: string): string =>
  `execution:${executionId}:storable:${callId}`;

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
    graph: graph.graph,
    parallel: graph.parallel,
    ...(graph.inputHash !== undefined && {
      inputHash: graph.inputHash,
    }),
    attempt: 1,
    state: 'pending',
  };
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
    ...(pending?.add && {
      isNews: true,
    }),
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
  ) {}

  /** The graph starts, or goes on: its record as an earlier run left it, or a new one. */
  open(
    executionId: string,
    start: Pick<GraphRecord, 'graph' | 'parallel' | 'inputHash' | 'next'>,
  ): Promise<GraphRecord> {
    const place = {
      executionId,
      graph: start.graph,
    };
    return this.exclusive(executionId, async () => {
      await this.change(place, (record) => {
        if (!record) {
          return {
            ...start,
            revision: 0,
          };
        }
        // A later release may declare more paths, and give one that was added a place among them.
        const next = Math.max(record.next, start.next);
        return record.inputHash === start.inputHash && record.next === next
          ? undefined
          : {
              ...record,
              inputHash: start.inputHash,
              next,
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
  ): Promise<void> {
    const place = {
      executionId,
      graph,
    };
    await this.exclusive(executionId, () =>
      this.change(place, (record) => {
        if (!record || (!record.isNews && !record.leftovers)) {
          return undefined;
        }
        const { isNews, leftovers: left, ...rest } = record;
        const remaining = left?.filter((callId) => !leftovers?.includes(callId)) ?? [];
        return {
          ...rest,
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
  async acknowledgeAll(executionId: string): Promise<void> {
    for (const { record: stored } of await this.list(executionId)) {
      const record = await this.current(executionId, stored.graph);
      if (record?.isNews) {
        await this.acknowledge(executionId, {
          ...record,
          leftovers: undefined,
        });
      }
    }
  }

  /** Whether a change landed since a run last took the execution up. */
  async hasNews(executionId: string): Promise<boolean> {
    return (await this.list(executionId)).some(
      ({ record }) => record.isNews === true || record.pending?.add !== undefined,
    );
  }

  /** What the dropped path at `callId` was, or `undefined` for one that was not dropped. */
  async dropped(executionId: string, callId: string): Promise<DroppedPath | undefined> {
    const raw = await this.storage.get<unknown>(droppedKey(executionId, callId));
    return DroppedSchema.safeParse(raw).data;
  }

  /** The `callId` of every path of the graph that was dropped. */
  async droppedOf(executionId: string, graph: string): Promise<ReadonlySet<string>> {
    const prefix = droppedKey(executionId, '');
    const keys = await this.storage.list(`${prefix}${graph}[`);
    return new Set(keys.map((key) => key.slice(prefix.length)));
  }

  /**
   * Makes a change to the graph with the id `parallel`. Resolves once it is stored, whoever
   * runs the graph.
   *
   * @throws GraphRefusal when it cannot be made.
   */
  apply(executionId: string, parallel: string, change: GraphChange): Promise<PathsReceipt> {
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
        const next = await this.plan(executionId, stored.record, change).catch(
          async (error: unknown) => {
            // Refused on records that another process was changing: it may have made this change.
            if (await this.isUnchanged(place, stored)) {
              throw error;
            }
            return 'changed' as const;
          },
        );
        if (next === 'changed') {
          continue;
        }
        if (!next) {
          return {
            status: 'duplicate',
          };
        }
        if (!(await this.replace(place, stored.raw, next))) {
          continue;
        }
        await this.carryOut(place);
        return {
          status: 'applied',
        };
      }
      throw new Error(`Graph '${parallel}' kept changing.`);
    });
  }

  /** Forgets the graphs that `isOver` accepts by their place, and what their changes left. */
  async forget(executionId: string, isOver: (graph: string) => boolean): Promise<void> {
    await this.exclusive(executionId, async () => {
      const over = (await this.list(executionId))
        .map(({ record }) => record.graph)
        .filter((graph) => isOver(graph));
      for (const graph of over) {
        // First, so that a process still carrying out a change of it finds it gone.
        await this.storage.delete(`${graphPrefix(executionId)}${graph}`);
        const place = {
          executionId,
          graph,
        };
        await this.deleteAll([
          ...(await this.storage.list(additionPrefix(place))),
          ...(await this.storage.list(`${droppedKey(executionId, graph)}[`)),
        ]);
      }
    });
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

  /** The graph's record with `change` in it, or `undefined` when there is nothing to change. */
  private plan(
    executionId: string,
    record: GraphRecord,
    change: GraphChange,
  ): Promise<GraphRecord | undefined> {
    if ('add' in change) {
      return this.planAddition(executionId, record, change.add);
    }
    if ('drop' in change) {
      return this.planDrop(executionId, record, change.drop);
    }
    return Promise.resolve(
      record.closed
        ? undefined
        : {
            ...record,
            revision: record.revision + 1,
            closed: true,
            isNews: true,
          },
    );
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
  ): Promise<GraphRecord | undefined> {
    const earlier = AdditionSchema.safeParse(
      await this.storage.get<unknown>(
        await additionKey(
          {
            executionId,
            graph: record.graph,
          },
          key,
        ),
      ),
    ).data;
    if (earlier && earlier.hash !== hash) {
      throw new GraphRefusal('key_reused', `the key '${key}' was used for another addition`);
    }
    if (earlier) {
      return undefined;
    }
    if (record.closed) {
      throw new GraphRefusal('closed', 'the graph was closed');
    }
    const added = nodes();
    checkTogether(added);
    const paths: AddedPath[] = [];
    for (const [offset, node] of added.entries()) {
      const callId = `${record.graph}${pathSegment(node.id)}`;
      await this.assertFree(executionId, callId, node.id);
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
        nonce: crypto.randomUUID(),
        node,
      });
    }
    await this.assertStorable(executionId, [
      ...paths.map(({ callId }) => callId),
      // As long as what the key of the addition ends with.
      `${record.graph}[${'0'.repeat(64)}]`,
    ]);
    return {
      ...record,
      next: record.next + paths.length,
      pending: {
        id: crypto.randomUUID(),
        add: {
          key,
          hash,
          paths,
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

  private async assertFree(executionId: string, callId: string, id: string): Promise<void> {
    if (await this.dropped(executionId, callId)) {
      throw new GraphRefusal('id_used', `the path '${id}' has run and was dropped`);
    }
    if (await this.paths.load(executionId, callId)) {
      throw new GraphRefusal('id_used', `the graph has a path '${id}'`);
    }
  }

  /** Those paths `node` depends on that completed and were dropped: they count as satisfied. */
  private async goneAmong(
    executionId: string,
    { graph }: GraphRecord,
    { id, dependsOn }: NodeToAdd,
    added: ReadonlyArray<NodeToAdd>,
  ): Promise<string[]> {
    const gone: string[] = [];
    for (const dependency of dependsOn ?? []) {
      if (added.some((other) => other.id === dependency)) {
        continue;
      }
      const callId = `${graph}${pathSegment(dependency)}`;
      const dropped = await this.dropped(executionId, callId);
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
      if (!(await this.paths.load(executionId, callId))) {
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
  ): Promise<GraphRecord | undefined> {
    const siblings = describePaths(
      (await this.paths.list(executionId)).filter(({ graph }) => graph === record.graph),
    );
    const drop: NonNullable<Operation['drop']> = [];
    for (const id of new Set(ids)) {
      const callId = `${record.graph}${pathSegment(id)}`;
      if (await this.dropped(executionId, callId)) {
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
      ? undefined
      : {
          ...record,
          pending: {
            id: crypto.randomUUID(),
            drop,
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
      await this.addPaths(place, stored.record, pending.add);
      await this.dropPaths(place.executionId, pending.drop ?? []);
      const next = carriedOut(stored.record);
      if (await this.replace(place, stored.raw, next)) {
        return next;
      }
      await this.removeStrays(place, pending);
    }
    throw new Error(`Graph '${place.graph}' kept changing.`);
  }

  private async addPaths(
    place: GraphPlace,
    record: GraphRecord,
    add: Operation['add'],
  ): Promise<void> {
    if (!add) {
      return;
    }
    for (const path of add.paths) {
      await this.paths.change(place.executionId, path.callId, (existing) =>
        existing ? undefined : pathRecordOf(record, path),
      );
    }
    await this.storage.set(await additionKey(place, add.key), {
      hash: add.hash,
    });
  }

  private async dropPaths(
    executionId: string,
    drop: NonNullable<Operation['drop']>,
  ): Promise<void> {
    for (const { callId, isDone } of drop) {
      // First, so that the path's id is never free.
      await this.storage.set(droppedKey(executionId, callId), {
        isDone,
      });
    }
    await this.paths.clear(
      executionId,
      drop.map(({ callId }) => callId),
    );
  }

  /**
   * Another process carried `operation` out as this one did. If it was long ago, the paths
   * may have run and been dropped since, or the graph may be over: what this one then made is
   * deleted again.
   */
  private async removeStrays(place: GraphPlace, operation: Operation): Promise<void> {
    const { executionId } = place;
    const current = await this.read(place);
    if (current?.record.pending?.id === operation.id) {
      return;
    }
    const { add, drop } = operation;
    if (!current) {
      await this.deleteAll([
        ...(add
          ? [
              await additionKey(place, add.key),
            ]
          : []),
        ...(drop ?? []).map(({ callId }) => droppedKey(executionId, callId)),
      ]);
    }
    for (const { callId } of add?.paths ?? []) {
      if (!current || (await this.dropped(executionId, callId))) {
        await this.paths.clear(executionId, [
          callId,
        ]);
      }
    }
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
