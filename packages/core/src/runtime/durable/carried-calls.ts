/**
 * The finished tool calls of model steps that a turn's own conversation does not hold: those of a
 * spawned child or of a parallel path (spec 23a § Children and paths of a replaced turn). A step's
 * ledger entry carries them once the entries beneath it are pruned, and the record of a turn holds
 * those of the turn that it replaced. A model step at the same path there goes on from them.
 */

import type { FunctionCallOutputItem } from '@noetic-tools/types';
import { z } from 'zod';
import { fitsByteCap } from '../../util/byte-cap';
import { isNotRun } from '../../util/not-run';

//#region Types

/** The kind of the steps whose calls are carried. */
const MODEL_STEP_KIND = 'callModel';

export const CarriedCallsSchema = z.object({
  /** The execution path of the model step that made the calls. */
  path: z.string().min(1),
  /** The same without the input of what code started (`StepLedgerEntry.flowPath`), when it differs. */
  flowPath: z.string().optional(),
  /** The calls in order, each with its result and with the reasoning that led to it. */
  items: z.array(z.unknown()),
});

export type CarriedCalls = z.infer<typeof CarriedCallsSchema>;

/** What is read of a step ledger's entry. */
interface RecordedEntry {
  readonly path: string;
  readonly flowPath?: string;
  readonly positions?: string[];
  readonly kind: string;
  readonly output?: unknown;
  readonly items?: unknown[];
  readonly itemNamespaces?: ReadonlyArray<unknown>;
  readonly contextNamespace?: string;
  readonly namespaceOwner?: string;
  readonly carriedCalls?: CarriedCalls[];
}

/** Of what is no item. */
const UNKNOWN_TYPE = 'unknown';

const ItemShapeSchema = z.object({
  type: z.string(),
  role: z.string().optional(),
  callId: z.string().optional(),
  // What tells the result of a call that was not run.
  id: z.string().optional(),
  status: z.string().optional(),
});

/** Ledger kind of a model-loop round's record. */
export const ROUND_KIND = 'callModel:round';
/** Ledger kind of one tool call's record within a round. */
export const CALL_KIND = 'callModel:call';
/** What follows a round's key in the key of a call recorded beneath it. */
export const CALL_SEGMENT = '/call:';
/** What follows a model step's path in the key of its round with this number. */
const ROUND_SEGMENT = '/round#';

const RoundShapeSchema = z.object({
  items: z.array(z.unknown()),
});
const CallShapeSchema = z.object({
  output: z.string(),
  itemId: z.string().optional(),
});

//#endregion

//#region Helpers

/** An item as far as it could be read. */
interface Read extends z.infer<typeof ItemShapeSchema> {
  readonly item: unknown;
}

/** What the model gave at once, with the reasoning that led to it, if there was any. */
interface Said {
  readonly reasoning: Read[];
  readonly items: Read[];
}

const isOfCall = ({ type }: Read): boolean =>
  type === 'function_call' || type === 'function_call_output';

/** `read` as what the model gave each time: what it heard ends one, and new reasoning begins one. */
function saidIn(read: ReadonlyArray<Read>): Said[] {
  const all: Said[] = [];
  let current: Said | undefined;
  for (const item of read) {
    const { type, role } = item;
    if (type === UNKNOWN_TYPE || type.startsWith('noetic:')) {
      // No provider is sent it.
      continue;
    }
    if (type === 'function_call_output' || (type === 'message' && role !== 'assistant')) {
      current = undefined;
      continue;
    }
    if (!current || (type === 'reasoning' && current.items.length > 0)) {
      current = {
        reasoning: [],
        items: [],
      };
      all.push(current);
    }
    (type === 'reasoning' ? current.reasoning : current.items).push(item);
  }
  return all;
}

/** The result of each call in `read`. A later call can have the id of one, and a result of its own. */
function resultsIn(read: ReadonlyArray<Read>): Map<Read, Read> {
  const found = new Map<Read, Read>();
  for (const [at, item] of read.entries()) {
    const next =
      item.type === 'function_call' && item.callId !== undefined
        ? read.slice(at + 1).find((later) => isOfCall(later) && later.callId === item.callId)
        : undefined;
    if (next?.type === 'function_call_output') {
      found.set(item, next);
    }
  }
  return found;
}

/** The result of the call that `entry` is the record of, as the conversation has it. */
function resultOf({ path, output }: RecordedEntry): unknown[] {
  const call = CallShapeSchema.safeParse(output).data;
  return call
    ? [
        resultItem(path.slice(path.lastIndexOf(CALL_SEGMENT) + CALL_SEGMENT.length), call),
      ]
    : [];
}

/** The `flowPath` of the model steps that have rounds among `entries`, by path: as they began. */
function flowPathsOf(entries: ReadonlyArray<RecordedEntry>): Map<string, string> {
  const found = new Map<string, string>();
  for (const { path, flowPath, kind } of entries) {
    const step = path.slice(0, path.lastIndexOf(ROUND_SEGMENT));
    if (kind === ROUND_KIND && flowPath !== undefined && !found.has(step)) {
      found.set(step, flowPath);
    }
  }
  return found;
}

/** The items of the rounds and calls among `entries`, in order, by the path of their model step. */
function itemsOfRounds(entries: ReadonlyArray<RecordedEntry>): Map<string, unknown[]> {
  const found = new Map<string, unknown[]>();
  const ofKind = (kind: string): RecordedEntry[] => entries.filter((entry) => entry.kind === kind);
  // Only the last round has records of its calls: a round that is done has their results itself.
  for (const entry of [
    ...ofKind(ROUND_KIND),
    ...ofKind(CALL_KIND),
  ]) {
    if (entry.contextNamespace !== undefined || !isInOwnConversation(entry)) {
      continue;
    }
    const step = entry.path.slice(0, entry.path.lastIndexOf(ROUND_SEGMENT));
    found.set(step, [
      ...(found.get(step) ?? []),
      ...(entry.kind === ROUND_KIND
        ? (RoundShapeSchema.safeParse(entry.output).data?.items ?? [])
        : resultOf(entry)),
    ]);
  }
  return found;
}

//#endregion

//#region Public API

/** What the conversation says of the call with this id, as its record has it. */
export function resultItem(
  callId: string,
  { itemId, output }: z.infer<typeof CallShapeSchema>,
): FunctionCallOutputItem {
  return {
    id: itemId ?? `result-${callId}`,
    type: 'function_call_output',
    status: 'completed',
    callId,
    output,
  };
}

/** The key of round `round` of the model step at `path`. */
export function roundPath(path: string, round: number): string {
  return `${path}${ROUND_SEGMENT}${round}`;
}

/** What a finished step added, but for what went into a named context beneath it. */
export function itemsOfStep({ items = [], itemNamespaces }: RecordedEntry): unknown[] {
  return items.filter((_item, at) => !itemNamespaces?.[at]);
}

/** Whether a model's tool call started the step at `path`: no step of another turn takes its place. */
export function isStartedByModel(path: string): boolean {
  return /\/call:[^/#]*\//.test(path);
}

/** Whether a step ran in a spawned child or a parallel path, whose conversation is its own. */
export function isInOwnConversation({
  path,
  positions = [],
  namespaceOwner,
}: RecordedEntry): boolean {
  const isInPath = [
    path,
    ...positions,
  ].some((place) => /#\d+\[/.test(place));
  return isInPath || namespaceOwner !== undefined;
}

/**
 * The calls among `items` that have a result, with it. The rest of what was said goes: a model that
 * is asked to go on must not find its answer given.
 *
 * What the model gave after some reasoning is only valid whole. So with a call that finished stays
 * all of it, a call without a result too: what the model is told of that is for whoever gives it
 * these items (`finishedCallsApart`). One that was not run is no finished call.
 */
export function finishedCalls(items: ReadonlyArray<unknown>): unknown[] {
  const read = items.map((item) => ({
    ...(ItemShapeSchema.safeParse(item).data ?? {
      type: UNKNOWN_TYPE,
    }),
    item,
  }));
  const results = resultsIn(read);
  const isFinished = (call: Read): boolean => {
    const result = results.get(call);
    return result !== undefined && !isNotRun(result);
  };
  return saidIn(read).flatMap((said) => {
    const finished = said.items.filter(isFinished);
    if (finished.length === 0) {
      return [];
    }
    const kept =
      said.reasoning.length > 0
        ? [
            ...said.reasoning,
            ...said.items,
          ]
        : finished;
    const told = kept
      .filter(({ type }) => type === 'function_call')
      .flatMap((call) => results.get(call)?.item ?? []);
    return [
      ...kept.map(({ item }) => item),
      ...told,
    ];
  });
}

/** What `entry` has of such calls: those it carries, and its own if it is a model step's. */
export function callsOfEntry(entry: RecordedEntry): CarriedCalls[] {
  const { path, positions, kind, carriedCalls = [] } = entry;
  const isNamed = entry.contextNamespace !== undefined;
  const own =
    kind === MODEL_STEP_KIND && !isNamed && isInOwnConversation(entry)
      ? finishedCalls(itemsOfStep(entry))
      : [];
  return own.length === 0
    ? carriedCalls
    : [
        ...carriedCalls,
        {
          path: positions?.at(-1) ?? path,
          ...(entry.flowPath !== undefined && {
            flowPath: entry.flowPath,
          }),
          items: own,
        },
      ];
}

/**
 * The finished calls of steps whose `entries` are about to go, those of model steps that did not
 * finish too: a path that failed, say, beside one that did not. The rounds of such a step do not
 * have what it went on from itself, which `carriedTo` gives.
 */
export function callsOfEntries(
  entries: ReadonlyArray<RecordedEntry>,
  carriedTo: (path: string) => ReadonlyArray<unknown>,
): CarriedCalls[] {
  const found = new Map<string, CarriedCalls>();
  const flowPaths = flowPathsOf(entries);
  for (const [path, items] of itemsOfRounds(entries)) {
    found.set(path, {
      path,
      flowPath: flowPaths.get(path),
      items: [
        ...carriedTo(path),
        ...finishedCalls(items),
      ],
    });
  }
  for (const calls of entries.flatMap(callsOfEntry)) {
    found.set(calls.path, calls);
  }
  return [
    ...found.values(),
  ].filter(isOfUse);
}

/** Whether a step of another turn can go on from `calls`. */
export function isOfUse({ path, items }: CarriedCalls): boolean {
  return items.length > 0 && !isStartedByModel(path);
}

/** Those of `calls` that fit in `cap` bytes next to the `encoded` JSON. Each step's go together. */
export function fittingCalls(
  calls: ReadonlyArray<CarriedCalls>,
  cap: number,
  encoded = '',
): CarriedCalls[] {
  let all = encoded;
  return calls.filter((step) => {
    const next = all + JSON.stringify(step);
    if (!fitsByteCap(next, cap)) {
      return false;
    }
    all = next;
    return true;
  });
}

//#endregion
