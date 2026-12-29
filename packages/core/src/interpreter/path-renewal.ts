/**
 * Readies a path of an open graph to run again after a failure (spec 03 § Open Graphs). A
 * step keeps a pending entry while its effect may be under way, and one that finds such an
 * entry goes by it instead of acting again. What a person has allowed to run again must act.
 */

import type { Context, NoeticError, StorageAdapter } from '@noetic-tools/types';
import { frameworkCast, NoeticErrorImpl } from '@noetic-tools/types';
import type { ContextImpl } from '../runtime/context-impl';
import { isBeneath } from '../runtime/durable/parking';
import { StepIntent } from '../runtime/durable/step-intent';
import type { StepLedger } from '../runtime/durable/step-ledger';
import { operationHash } from '../runtime/durable/step-ledger';
import type { PendingEntry } from './connection-steps';
import { pendingEntryKey, pendingEntryOf, resumesFromCursor, runRootOf } from './connection-steps';

//#region Types

interface Renewal {
  readonly storage: StorageAdapter;
  readonly ledger: StepLedger;
  /** What every pending entry's key of the run starts with. */
  readonly root: string;
}

/** A pending entry, as stored and by its place in the run. */
interface Stored {
  /** Its key without the run's root. */
  readonly place: string;
  readonly raw: unknown;
  /** The entry, when it is one of a `call` or a `wait`. */
  readonly entry: PendingEntry | undefined;
  readonly intent: StepIntent;
}

type IsMeant = (error: NoeticError, stored: Stored) => boolean;

const SESSION_SUFFIX = '/acp-session';

//#endregion

//#region Helpers

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function textAt(value: unknown, name: string): string | undefined {
  const field = isRecord(value) ? value[name] : undefined;
  return typeof field === 'string' ? field : undefined;
}

/** Whether the step noted that its effect is over and that it failed. */
function isKnownFailure(raw: unknown): boolean {
  return isRecord(raw) && raw.failed === true;
}

/** Listens on from where it was, with its time anew; one that cannot starts as new. */
async function renewWait(intent: StepIntent, entry: PendingEntry): Promise<void> {
  if (entry.matched) {
    return;
  }
  if (!resumesFromCursor(entry)) {
    await intent.clear();
    return;
  }
  const { deadline: _expired, ...rest } = entry;
  await intent.write(rest);
}

/** The agent starts over in a new session, so the calls it made in the old one are not this one's. */
async function forgetAgentCalls(
  { storage, ledger, root }: Renewal,
  step: string,
  session: unknown,
): Promise<void> {
  const calls = textAt(session, 'bridgePath') ?? step;
  for (const prefix of new Set([
    step,
    calls,
  ])) {
    for (const key of await storage.list(`${root}${prefix}/`)) {
      if (!key.endsWith(SESSION_SUFFIX)) {
        await clearIntent(storage, key, ledger);
      }
    }
  }
  await ledger.dropWithin(calls);
}

async function clearIntent(
  storage: StorageAdapter,
  key: string,
  ledger: StepLedger,
): Promise<void> {
  const intent = new StepIntent(storage, key, ledger);
  await intent.read();
  await intent.clear();
}

/** Whether a note of a launch or a session is of the step that `error` names. */
function isOfStep(error: NoeticError, { raw }: Stored): boolean {
  return 'stepId' in error && textAt(raw, 'stepId') === error.stepId;
}

/** Per kind of unknown outcome, whether `error` is about this entry. */
const IS_MEANT: Partial<Record<NoeticError['kind'], IsMeant>> = {
  // One that no longer reads as an entry is known by its place, which the key ends with.
  connection_outcome_unknown: (error, { entry, place }) =>
    'key' in error && (entry ? error.key === entry.key : error.key.endsWith(`:${place}`)),
  acp_outcome_unknown: (error, stored) =>
    stored.place.endsWith(SESSION_SUFFIX) && isOfStep(error, stored),
  subprocess_outcome_unknown: (error, stored) =>
    /\/(subprocess|command)$/.test(stored.place) && isOfStep(error, stored),
};

/** A wait that starts as new does not go by what its `around` had started. */
async function forgetAround({ storage, ledger, root }: Renewal, wait: string): Promise<void> {
  for (const key of await storage.list(`${root}${wait}`)) {
    if (isBeneath(key, `${root}${wait}`) && /\/wait-child:\d+$/.test(key)) {
      await clearIntent(storage, key, ledger);
    }
  }
}

/** Starts the step anew if it failed, and has a wait listen on otherwise. */
async function renewEntry(renewal: Renewal, { raw, place, entry, intent }: Stored): Promise<void> {
  if (!isKnownFailure(raw)) {
    if (entry?.kind === 'wait') {
      await renewWait(intent, entry);
    }
    return;
  }
  if (place.endsWith(SESSION_SUFFIX)) {
    await forgetAgentCalls(renewal, place.slice(0, -SESSION_SUFFIX.length), raw);
  }
  if (entry?.kind === 'wait') {
    await forgetAround(renewal, entry.position ?? place);
  }
  if (entry?.kind === 'call') {
    // It is known now, and holds no other call up.
    await renewal.ledger.giveUp({
      place,
      call: operationHash(entry),
      key: entry.key,
    });
  }
  // Last, so that a process that dies in between leaves the rest to the next.
  await intent.clear();
}

/**
 * The error of a step that was cut off mid-effect and that nothing can pick up again, or
 * `undefined` when the entry is of none such.
 */
function openQuestion(
  { ledger }: Renewal,
  { raw, place, entry }: Stored,
): NoeticErrorImpl | undefined {
  const step = place.replace(/\/(acp-session|subprocess|command)$/, '');
  if (isKnownFailure(raw) || ledger.hasResultFor(textAt(raw, 'position') ?? step)) {
    return undefined;
  }
  if (entry) {
    const isOpen =
      entry.kind === 'call' &&
      (entry.outcomeUnknown === true ||
        (entry.effect !== false && !entry.once && entry.taskId === undefined));
    return isOpen
      ? new NoeticErrorImpl({
          kind: 'connection_outcome_unknown',
          connection: entry.connection,
          op: entry.op ?? entry.stepId,
          key: entry.key,
        })
      : undefined;
  }
  const stepId = textAt(raw, 'stepId');
  if (step === place || stepId === undefined) {
    return undefined;
  }
  return new NoeticErrorImpl({
    kind: place.endsWith(SESSION_SUFFIX) ? 'acp_outcome_unknown' : 'subprocess_outcome_unknown',
    stepId,
  });
}

/** Where the step that left `stored` sits in the run. */
function placeOf({ raw, place }: Stored): string {
  return textAt(raw, 'position') ?? place;
}

/** What the steps of the run left pending. */
async function storedEntries({ storage, ledger, root }: Renewal): Promise<Stored[]> {
  const found: Stored[] = [];
  for (const key of await storage.list(root)) {
    const intent = new StepIntent(storage, key, ledger);
    const raw = await intent.read();
    if (raw !== null) {
      found.push({
        place: key.slice(root.length),
        raw,
        entry: pendingEntryOf(raw),
        intent,
      });
    }
  }
  return found;
}

function renewalOf(ctx: ContextImpl): Renewal | undefined {
  const { ledger, harness } = ctx;
  const { storage } = frameworkCast<{
    config: {
      storage?: StorageAdapter;
    };
  }>(harness).config;
  return storage && ledger
    ? {
        storage,
        ledger,
        root: pendingEntryKey(runRootOf(frameworkCast<Context>(ctx)).id, ''),
      }
    : undefined;
}

/**
 * Notes that the step `answered` is about may act again. It says so until nothing else is
 * asked. Steps with one id are answered for one at a time.
 */
async function noteAnswer(
  renewal: Renewal,
  within: Stored[],
  answered: NoeticError | undefined,
): Promise<Stored[]> {
  const isMeant = answered && IS_MEANT[answered.kind];
  if (!isMeant) {
    return within;
  }
  const meant = within.filter((stored) => !isKnownFailure(stored.raw) && isMeant(answered, stored));
  // One that is no question was picked up again and turned out to be lost.
  const found = meant.find((stored) => openQuestion(renewal, stored)) ?? meant[0];
  if (!found || !isRecord(found.raw)) {
    return within;
  }
  const raw = {
    ...found.raw,
    failed: true,
  };
  await found.intent.write(raw);
  return within.map((stored) =>
    stored === found
      ? {
          ...stored,
          raw,
        }
      : stored,
  );
}

/**
 * The call that `key` was sent with may be one of a step elsewhere, such as in the graph of an earlier
 * run that had another input: it holds up no call of the path any more.
 */
async function settleElsewhere(
  { ledger }: Renewal,
  within: ReadonlyArray<Stored>,
  key: string,
): Promise<void> {
  if (!within.some(({ entry }) => entry?.key === key)) {
    await ledger.settleSent(key);
  }
}

//#endregion

//#region Public API

/** Where the steps of the run that left something pending sit. */
export async function pendingPlaces(ctx: ContextImpl): Promise<string[]> {
  const renewal = renewalOf(ctx);
  return renewal ? (await storedEntries(renewal)).map(placeOf) : [];
}

/** Drops what the steps beneath `places` left pending: they are over, and none of them runs again. */
export async function dropPending(ctx: ContextImpl, places: ReadonlyArray<string>): Promise<void> {
  const renewal = renewalOf(ctx);
  for (const stored of renewal ? await storedEntries(renewal) : []) {
    const at = placeOf(stored);
    if (places.some((place) => isBeneath(at, place))) {
      await stored.intent.clear();
    }
  }
}

/**
 * Renews what the steps of the path running on `ctx` left pending: its waits start their
 * time over, and what failed is started anew. So is the step that `answered` is about: an
 * error that says nobody knows whether its effect landed. When another step was cut off mid-effect,
 * nothing is renewed yet, and this resolves the error that asks about that one: were the path
 * to run first, steps beside each other could keep cutting one another off.
 */
export async function renewPath(
  ctx: ContextImpl,
  answered: NoeticError | undefined,
): Promise<NoeticErrorImpl | undefined> {
  const renewal = renewalOf(ctx);
  if (!renewal) {
    return undefined;
  }
  const within = (await storedEntries(renewal)).filter((stored) =>
    isBeneath(placeOf(stored), ctx.currentPath()),
  );
  if (answered?.kind === 'connection_outcome_unknown') {
    await settleElsewhere(renewal, within, answered.key);
  }
  const noted = await noteAnswer(renewal, within, answered);
  for (const stored of noted) {
    const question = openQuestion(renewal, stored);
    if (question) {
      return question;
    }
  }
  // A session clears what is beneath it, so that comes first: it was read before.
  for (const stored of [
    ...noted.filter(({ place }) => !place.endsWith(SESSION_SUFFIX)),
    ...noted.filter(({ place }) => place.endsWith(SESSION_SUFFIX)),
  ]) {
    await renewEntry(renewal, stored);
  }
  return undefined;
}

//#endregion
