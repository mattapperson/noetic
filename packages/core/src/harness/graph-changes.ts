/**
 * Reads a `PathsItem` a host passed to `execute()`, and checks the paths it adds against the
 * document of the graph they are for (spec 03 § Adding Paths).
 */

import type { ContextData, PathsItem, PathsRefusal, Step, WorkflowNode } from '@noetic-tools/types';
import {
  isNoeticConfigError,
  NoeticConfigError,
  NoeticErrorImpl,
  PATHS_ITEM_TYPE,
} from '@noetic-tools/types';
import { z } from 'zod';
import type { OpenGraphSite } from '../builders/workflow-hydration';
import { openGraphsOf } from '../builders/workflow-open-graphs';
import { paramUses } from '../builders/workflow-params';
import { canonicalizeValue } from '../runtime/durable/cassette-policy';
import type { GraphChange } from '../runtime/graph-records';
import { GraphRefusal } from '../runtime/graph-records';
import { hashText } from '../util/hash-text';
import { stepsIn } from './flow-version';

//#region Types

/** Longest `key` of an addition, which is part of a storage key. */
const MAX_KEY_LENGTH = 256;

const target = {
  type: z.literal(PATHS_ITEM_TYPE),
  parallel: z.string().min(1),
};

const PathsItemSchema = z.union([
  z.strictObject({
    ...target,
    // Half of a surrogate pair cannot be part of a storage key.
    key: z
      .string()
      .min(1)
      .max(MAX_KEY_LENGTH)
      .regex(/^\P{Surrogate}*$/u),
    add: z.array(z.unknown()).min(1),
  }),
  z.strictObject({
    ...target,
    close: z.literal(true),
  }),
  z.strictObject({
    ...target,
    drop: z.array(z.string().min(1)).min(1),
  }),
  z.strictObject({
    ...target,
    compact: z.strictObject({
      beforeRevision: z.number().int().nonnegative().optional(),
      beforeMs: z.number().finite().nonnegative().optional(),
    }),
  }),
]);

/** A `PathsItem`, read. */
export interface ReadPathsItem {
  readonly threadId: string;
  readonly change: z.infer<typeof PathsItemSchema>;
}

/** What a harness needs to know of itself to check added paths. */
export interface AdditionHost {
  readonly params: Readonly<Record<string, unknown>>;
  /** Why this harness cannot run a step, if it cannot. */
  refusalOf(step: Step<ContextData, string, string>): Error | undefined;
}

//#endregion

//#region Public API

/** The error `execute()` fails with for a change that cannot be made. */
export function pathsRefused(
  {
    threadId,
    parallel,
  }: {
    threadId: string;
    parallel: string;
  },
  {
    code,
    reason,
  }: {
    code: PathsRefusal;
    reason: string;
  },
): NoeticErrorImpl {
  return new NoeticErrorImpl({
    kind: 'paths_refused',
    threadId,
    parallel,
    code,
    reason,
  });
}

/** `error` as `execute()` fails with it: a refusal of a change to `graph` as `paths_refused`. */
export function asPathsRefusal(
  graph: {
    threadId: string;
    parallel: string;
  },
  error: unknown,
): unknown {
  return error instanceof GraphRefusal ? pathsRefused(graph, error) : error;
}

/** @throws NoeticError `paths_refused` for an item that is not one. */
export function readPathsItem(threadId: string, item: PathsItem): ReadPathsItem {
  const parsed = PathsItemSchema.safeParse(asJson(item));
  if (parsed.success) {
    return {
      threadId,
      change: parsed.data,
    };
  }
  throw pathsRefused(
    {
      threadId,
      parallel: String(item.parallel),
    },
    {
      code: 'invalid',
      reason: `the item names a 'parallel' and has one of: 'add' (nodes) with a 'key' of at most ${MAX_KEY_LENGTH} characters, 'close': true, 'drop' (path ids), or 'compact'`,
    },
  );
}

/** What the item changes. Its nodes are checked only once they are known to be new. */
export function graphChangeOf(
  { change }: ReadPathsItem,
  site: OpenGraphSite | undefined,
  host: AdditionHost,
): GraphChange {
  if ('add' in change) {
    return {
      add: {
        key: change.key,
        hash: hashText(JSON.stringify(canonicalizeValue(change.add))),
        nodes: () => checkedNodes(change.add, site, host),
      },
    };
  }
  if ('drop' in change) {
    return {
      drop: change.drop,
    };
  }
  if ('compact' in change) {
    return {
      compact: change.compact,
    };
  }
  return {
    close: true,
  };
}

/** The open graphs of every document that runs in the tree under `root`, by id. */
export function openGraphsIn(root: Step | undefined): ReadonlyMap<string, OpenGraphSite> {
  return new Map(allOpenGraphs(root));
}

/**
 * Why the open graphs of `root` cannot run: a change names a graph by its id alone, and a
 * cassette replays none.
 */
export function openGraphRefusal(root: Step, hasCassette: boolean): NoeticConfigError | undefined {
  const sites = new Map<string, OpenGraphSite>();
  for (const [id, site] of allOpenGraphs(root)) {
    if (hasCassette) {
      return unreachableGraph(id, 'a cassette cannot replay what is added to it');
    }
    if ((sites.get(id) ?? site) !== site) {
      return unreachableGraph(id, 'two workflows of the flow have an open graph with this id');
    }
    sites.set(id, site);
  }
  return undefined;
}

/** Why a graph that takes additions cannot run where nothing could add to it, or close it. */
export function unreachableGraph(id: string | undefined, why: string): NoeticConfigError {
  return new NoeticConfigError({
    code: 'OPEN_GRAPH_UNREACHABLE',
    message: `inParallel '${id}' is 'open', but ${why}.`,
    hint: "Run its workflow as the agentGraph of a harness without 'cassette', start it with harness.execute(), and give each open graph of the flow an id of its own.",
  });
}

//#endregion

//#region Helpers

function allOpenGraphs(root: Step | undefined): Array<
  [
    string,
    OpenGraphSite,
  ]
> {
  return (root ? stepsIn(root) : []).flatMap((step) => [
    ...openGraphsOf(step),
  ]);
}

/** `item` as storage would hand it back, or `undefined` when JSON cannot hold it. */
function asJson(item: PathsItem): unknown {
  try {
    return JSON.parse(JSON.stringify(item));
  } catch {
    return undefined;
  }
}

function checkedNodes(
  nodes: ReadonlyArray<unknown>,
  site: OpenGraphSite | undefined,
  { params, refusalOf }: AdditionHost,
): ReadonlyArray<WorkflowNode> {
  if (!site) {
    throw new GraphRefusal(
      'not_open',
      'the flow this harness would run the turn on has no such open graph',
    );
  }
  const checked = checkedAt(site, nodes);
  const unknown = checked.nodes.flatMap(paramUses).find((use) => !Object.hasOwn(params, use.name));
  if (unknown) {
    throw new GraphRefusal(
      'invalid',
      `${unknown.where} reads harness param '${unknown.name}', which the harness does not have`,
    );
  }
  for (const step of checked.steps) {
    const refusal = refusalOf(step);
    if (refusal) {
      throw new GraphRefusal('invalid', refusal.message);
    }
  }
  return checked.nodes;
}

function checkedAt(
  site: OpenGraphSite,
  nodes: ReadonlyArray<unknown>,
): ReturnType<OpenGraphSite['check']> {
  try {
    return site.check(nodes);
  } catch (error) {
    if (!isNoeticConfigError(error)) {
      throw error;
    }
    throw new GraphRefusal('invalid', error.message);
  }
}

//#endregion
