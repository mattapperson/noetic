/**
 * Observation plans (spec 35 § Observed connections): what makes an operation
 * safe to read on an interval, the checks a plan passes before it is run, and
 * the pure pieces that read a listing with it — where the records are, what
 * identifies one, what counts as a change, which event a change is.
 *
 * Nothing here calls a connection or a model.
 */

import type {
  ConnectionEventInfo,
  ConnectionManifest,
  ConnectionOperationInfo,
  ConnectionPolicy,
  ConnectionTrigger,
  ObservationCollection,
  ObservationPlan,
  ObservedChange,
} from '@noetic-tools/types';
import { hashString, OBSERVED_RECORD, ObservationPlanSchema } from '@noetic-tools/types';
import { isForModel } from '../util/model-visibility';
import { evaluatePolicy } from './policy';
import { isPlainRecord, ownValue } from './values';

//#region Types

/** Who wrote a plan. A host may vouch for an operation a model may not pick. */
export type PlanOrigin = 'generated' | 'supplied';

/** What an operation is checked against before a plan may read it. */
export interface ReadCheck {
  readonly manifest: ConnectionManifest;
  readonly policy: ConnectionPolicy | undefined;
  readonly origin: PlanOrigin;
}

/** A plan that parsed, or what was wrong with it. */
export type ParsedPlan =
  | {
      readonly plan: ObservationPlan;
    }
  | {
      readonly problems: ReadonlyArray<string>;
    };

/** One page of a listing, read by a plan. */
export type PageOfRecords =
  | {
      readonly records: ReadonlyArray<{
        readonly id: string;
        readonly digest: string;
        readonly record: unknown;
      }>;
    }
  | {
      readonly problem: string;
    };

//#endregion

//#region Constants

const CHANGES: ReadonlyArray<ObservedChange> = [
  'created',
  'updated',
  'deleted',
];

/**
 * What an observed change looks like to a trigger. `checkTrigger` reads it as
 * it reads an event a connection declares, so an expression that reads a field
 * the payload does not have (`event.payload.from`, for `event.payload.record.from`)
 * fails when the trigger is checked.
 */
export const OBSERVED_EVENT_INFO: ConnectionEventInfo = {
  name: `${OBSERVED_RECORD}.*`,
  description: 'A record the harness saw appear, change or go while reading the connection.',
  replay: 'durable',
  payloadSchema: {
    type: 'object',
    properties: {
      collection: {
        type: 'string',
      },
      id: {
        type: 'string',
      },
      record: {},
      detail: {},
    },
    required: [
      'collection',
      'id',
    ],
  },
};

//#endregion

//#region Patterns

function escapeLiteral(text: string): string {
  return text.replace(/[\\^$.|?+()[\]{}]/g, '\\$&');
}

/** Whether a trigger's `connection` or `event` is a pattern: it holds `*`. */
export function isPattern(text: string): boolean {
  return text.includes('*');
}

/** Whether `name` is what `pattern` says: `*` is any run of characters, the rest is literal. */
export function matchesPattern(pattern: string, name: string): boolean {
  if (!isPattern(pattern)) {
    return pattern === name;
  }
  return new RegExp(`^${pattern.split('*').map(escapeLiteral).join('.*')}$`).test(name);
}

/**
 * Whether a trigger is served by observation on a connection that declares
 * no event for it. Its event must be a pattern or the name of a change
 * (`.created`, `.updated`, `.deleted`). A trigger that names both its
 * connection and such an event must also ask for it, with `record.<change>`
 * or an `observation`: otherwise a misspelt event name would be watched for
 * instead of refused.
 */
export function couldBeObserved(
  trigger: Pick<ConnectionTrigger, 'connection' | 'event' | 'observation'>,
): boolean {
  const { event } = trigger;
  if (isPattern(event)) {
    return true;
  }
  // `<collection>.<change>`, where the collection is a name a plan could give one.
  const [collection, change, ...more] = event.split('.');
  const named =
    collection !== undefined &&
    /^[a-z][a-z0-9_-]*$/.test(collection) &&
    more.length === 0 &&
    CHANGES.some((known) => known === change);
  if (!named) {
    return false;
  }
  return (
    isPattern(trigger.connection) ||
    trigger.observation !== undefined ||
    event.startsWith(`${OBSERVED_RECORD}.`)
  );
}

/**
 * The event type a change is delivered as to a trigger whose event is
 * `pattern`: `record.<change>` when the pattern takes it, else
 * `<collection>.<change>`. Undefined when it takes neither.
 */
export function eventTypeFor(
  pattern: string,
  collection: string,
  change: ObservedChange,
): string | undefined {
  return [
    `${OBSERVED_RECORD}.${change}`,
    `${collection}.${change}`,
  ].find((name) => matchesPattern(pattern, name));
}

/** Why `pattern` will never hear from `plan`, or nothing when some change of it fits. */
export function unmatchedBy(pattern: string, plan: ObservationPlan): string | undefined {
  const fits = plan.collections.some((collection) =>
    CHANGES.some((change) => eventTypeFor(pattern, collection.name, change) !== undefined),
  );
  if (fits) {
    return undefined;
  }
  const have = plan.collections.map((collection) => `'${collection.name}'`).join(', ') || 'none';
  const [named, change] = pattern.split('.');
  const literal =
    !isPattern(pattern) && named !== undefined && CHANGES.some((known) => known === change);
  return literal
    ? `its observation plan has no collection '${named}' (collections: ${have})`
    : `no change its observation plan reports matches '${pattern}' (collections: ${have})`;
}

//#endregion

//#region Operations

/**
 * Whether an operation may be read on an interval. One that declares
 * `effects: false` may; one that declares no `effects` may when its server
 * hints it is read-only. One that says nothing may only when the host named it
 * in a plan of its own. One with `effects`, or that policy refuses or holds
 * for approval, never.
 */
export function refusalOf(op: string, on: ReadCheck): string | undefined {
  const { policy, origin } = on;
  const info = ownValue(on.manifest.operations, op);
  if (!info) {
    return `the connection has no operation '${op}'`;
  }
  if (origin === 'generated' && !isForModel(info)) {
    return `operation '${op}' is for the server's own page, not the model`;
  }
  if (info.effects === true || info.once === true) {
    return `operation '${op}' has effects; an observation plan only reads`;
  }
  const verdict = evaluatePolicy(policy, op, info.guarded === true);
  if (verdict.kind === 'deny') {
    return verdict.reason;
  }
  if (verdict.needsApproval) {
    return `operation '${op}' needs approval, and nobody is there to give it on a poll`;
  }
  // A tool that says it writes or destroys is taken at its word, whoever wrote the plan.
  if (info.annotations?.readOnlyHint === false || info.annotations?.destructiveHint === true) {
    return `operation '${op}' says it is not read-only; an observation plan only reads`;
  }
  const declared = info.effects === false || info.annotations?.readOnlyHint === true;
  if (!declared && origin === 'generated') {
    return `operation '${op}' does not say it has no effects (effects: false, or readOnlyHint); only a plan the host supplies may name it`;
  }
  return undefined;
}

/** The operations a generated plan may name. */
export function readOperations(
  manifest: ConnectionManifest,
  policy: ConnectionPolicy | undefined,
): ConnectionOperationInfo[] {
  return Object.values(manifest.operations)
    .filter(
      (info) =>
        refusalOf(info.name, {
          manifest,
          policy,
          origin: 'generated',
        }) === undefined,
    )
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Whether a supplied plan could name any operation of the connection. */
export function hasReadableOperation(
  manifest: ConnectionManifest,
  policy: ConnectionPolicy | undefined,
): boolean {
  return suppliable(manifest, policy).length > 0;
}

/** The operations a supplied plan may name, by name. */
function suppliable(
  manifest: ConnectionManifest,
  policy: ConnectionPolicy | undefined,
): ConnectionOperationInfo[] {
  return Object.values(manifest.operations)
    .filter(
      (info) =>
        refusalOf(info.name, {
          manifest,
          policy,
          origin: 'supplied',
        }) === undefined,
    )
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The operations a plan names: its listings and its detail reads. */
export function operationsOf(plan: ObservationPlan): Set<string> {
  return new Set(
    plan.collections.flatMap((collection) => [
      collection.list.op,
      ...(collection.detail
        ? [
            collection.detail.op,
          ]
        : []),
    ]),
  );
}

/**
 * What a plan depends on in a manifest, as one value: the operations it may
 * read, by name and schemas. A plan written against another value is stale.
 */
export function manifestFingerprint(
  manifest: ConnectionManifest,
  on: {
    readonly policy: ConnectionPolicy | undefined;
    /** Only these operations, when a plan names the ones it depends on. */
    readonly only?: ReadonlySet<string>;
  },
): string {
  const operations = suppliable(manifest, on.policy).filter(
    (info) => on.only === undefined || on.only.has(info.name),
  );
  return hashString(
    stableStringify(
      operations.map((info) => [
        info.name,
        info.inputSchema,
        info.outputSchema ?? null,
        info.effects ?? null,
        info.annotations?.readOnlyHint ?? null,
        // A plan a model wrote may not name such an operation, so it is stale.
        ...(isForModel(info)
          ? []
          : [
              'not-for-model',
            ]),
      ]),
    ),
  );
}

//#endregion

//#region Checking a plan

/** Parses what a planner, a trigger or storage gave as a plan. Text is read as JSON, fenced or not. */
export function parsePlan(raw: unknown): ParsedPlan {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(unfenced(raw));
    } catch (e) {
      return {
        problems: [
          `the plan is not JSON: ${e instanceof Error ? e.message : String(e)}`,
        ],
      };
    }
  }
  const parsed = ObservationPlanSchema.safeParse(value);
  if (parsed.success) {
    return {
      plan: parsed.data,
    };
  }
  return {
    problems: parsed.error.issues.map(
      (issue) => `${issue.path.join('.') || 'plan'}: ${issue.message}`,
    ),
  };
}

/** What stops `plan` being run against a connection: empty when nothing does. */
export function checkPlan(plan: ObservationPlan, on: ReadCheck): string[] {
  const problems: string[] = [];
  if (plan.collections.length === 0) {
    problems.push('the plan watches no collection');
  }
  const names = new Set<string>();
  for (const collection of plan.collections) {
    if (names.has(collection.name)) {
      problems.push(`collection '${collection.name}' is named twice`);
    }
    names.add(collection.name);
    for (const op of [
      collection.list.op,
      ...(collection.detail
        ? [
            collection.detail.op,
          ]
        : []),
    ]) {
      const refusal = refusalOf(op, on);
      if (refusal) {
        problems.push(`collection '${collection.name}': ${refusal}`);
      }
    }
  }
  return problems;
}

function unfenced(text: string): string {
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  return (fence?.[1] ?? text).trim();
}

//#endregion

//#region Reading with a plan

/** `JSON.stringify` with object keys sorted at every depth. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  if (!isPlainRecord(value)) {
    return JSON.stringify(value) ?? 'null';
  }
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    .join(',')}}`;
}

/** The value at a dotted path, or undefined when the path leaves the value. */
export function valueAt(value: unknown, path: string | undefined): unknown {
  if (path === undefined || path === '') {
    return value;
  }
  let at = value;
  for (const key of path.split('.')) {
    if (!isPlainRecord(at)) {
      return undefined;
    }
    at = at[key];
  }
  return at;
}

function without(value: unknown, path: ReadonlyArray<string>): unknown {
  const [key, ...rest] = path;
  if (key === undefined || !isPlainRecord(value) || !Object.hasOwn(value, key)) {
    return value;
  }
  const { [key]: inner, ...others } = value;
  return rest.length === 0
    ? others
    : {
        ...others,
        [key]: without(inner, rest),
      };
}

/** What of a record counts as a change: its `watch` fields, or all of it, less its `ignore` fields. */
function watched(collection: ObservationCollection, record: unknown): unknown {
  if (collection.watch) {
    return collection.watch.map((path) => valueAt(record, path) ?? null);
  }
  let kept = record;
  for (const path of collection.ignore ?? []) {
    kept = without(kept, path.split('.'));
  }
  return kept;
}

/**
 * What decides whether a collection's stored snapshot still means anything:
 * how its records are listed, found, identified and compared. A plan that
 * changes any of these starts that collection from a new baseline.
 */
export function collectionFingerprint(collection: ObservationCollection): string {
  return hashString(
    stableStringify([
      collection.list,
      collection.items ?? null,
      collection.id,
      collection.watch ?? null,
      collection.ignore ?? null,
    ]),
  );
}

/** The records in one page of a collection's listing, each with its id and what it looked like. */
export function recordsOf(collection: ObservationCollection, output: unknown): PageOfRecords {
  const items = valueAt(output, collection.items);
  if (!Array.isArray(items)) {
    return {
      problem: `'${collection.list.op}' returned no array at '${collection.items ?? '(the output)'}'`,
    };
  }
  const records: Array<{
    id: string;
    digest: string;
    record: unknown;
  }> = [];
  for (const record of items) {
    const id = valueAt(record, collection.id);
    if (typeof id !== 'string' && typeof id !== 'number') {
      return {
        problem: `a record of '${collection.list.op}' has no string or number at '${collection.id}'`,
      };
    }
    // The one id a plain object cannot hold as a key of its own.
    if (id === '__proto__') {
      continue;
    }
    records.push({
      id: String(id),
      digest: hashString(stableStringify(watched(collection, record))),
      record,
    });
  }
  return {
    records,
  };
}

//#endregion
