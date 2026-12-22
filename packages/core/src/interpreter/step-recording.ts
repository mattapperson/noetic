/**
 * A step's record in the ledger (spec 23a): replaying the one an earlier run left, and
 * writing one when the step completes.
 */

import type { Context, Item, Step, StorageGuard } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import type { EventSink } from '../runtime/broadcaster-utils';
import { emitFrameworkEvent } from '../runtime/broadcaster-utils';
import type { ContextImpl } from '../runtime/context-impl';
import {
  markNamespaceState,
  publishNamespaceState,
  recordNamespaceState,
  replayNamespaceState,
} from '../runtime/durable/namespace-checkpoints';
import type { StepLedger, StepLedgerEntry } from '../runtime/durable/step-ledger';
import { REPLAY_KEY_PREFIX } from '../runtime/durable/step-ledger';
import { dropReplayedSteers } from '../runtime/steer-inbox';
import { appendReplayed } from './emit-items';
import { verifyUnrecordedWriter } from './named-context';
import { parseRecordedItems } from './recorded-items';
import type { RecordedCleanup } from './step-scope';

//#region Types

/** Where one dispatch of a step records and replays. */
export interface StepRecord {
  readonly ledger: StepLedger | undefined;
  /** Undefined when the step bypasses the ledger. */
  readonly ledgerKey: string | undefined;
  readonly inputHash: string | undefined;
  /** The dispatch's positional path, where what ran beneath it recorded. */
  readonly positionalPath: string | undefined;
  readonly lane: ContextImpl | null;
}

/** What a step that ran to its end came to. */
interface CompletedStep<TContext, I, O> {
  step: Step<TContext, I, O>;
  output: O;
  /** Body runs of a JSON workflow loop, for `$runs` on replay. */
  runs: number | undefined;
}

/** A replayed step: its output, and the work still putting back what else it recorded. */
export interface ReplayedStep<O> {
  output: O;
  runs: number | undefined;
  restored: Promise<void>[];
}

//#endregion

//#region Record of a dispatch

/** Opens the record of a dispatch running on `lane`, a view of `ctx`. */
export function openStepRecord(
  ledgerKey: string | undefined,
  ctx: ContextImpl | null,
  lane: ContextImpl | null,
): StepRecord {
  if (ledgerKey === undefined) {
    lane?.skipLedger();
  }
  const dispatch = lane?.currentDispatch();
  return {
    ledger: ctx?.ledger,
    ledgerKey,
    inputHash: ledgerKey === undefined ? undefined : dispatch?.inputHash,
    positionalPath: dispatch?.path,
    lane,
  };
}

/** Whether anything came of a dispatch: a written record, or a completed step without one. */
export class StepReceipt {
  private readonly priorSequence: number | undefined;
  private isAccepted = false;

  constructor(private readonly record: StepRecord) {
    this.priorSequence = this.sequence();
  }

  /** True once this dispatch has written its record, not an earlier run or attempt. */
  isWritten(): boolean {
    return this.sequence() !== this.priorSequence;
  }

  /** Notes that the step completed, whether or not the ledger kept its record. */
  accept(): void {
    this.isAccepted = true;
  }

  /** Lets go of the dispatch when nothing came of it. */
  close(): void {
    if (!this.isAccepted && !this.isWritten()) {
      this.record.lane?.releaseDispatch();
    }
  }

  private sequence(): number | undefined {
    const { ledger, ledgerKey } = this.record;
    return ledgerKey === undefined ? undefined : ledger?.sequenceOf(ledgerKey);
  }
}

//#endregion

//#region Replay

/**
 * Resume path: when a previous run recorded this exact step at `ledgerKey` on the same
 * input, replay its output instead of re-running, put the items it appended back on
 * `stepCtx`'s item log, and emit `step_replayed`. Returns undefined when there
 * is nothing to replay so the caller dispatches the step normally.
 *
 * The items go back through `stepCtx` so the lanes above it note them too: a parent
 * that completes on this resumed run records everything beneath it, replayed or not.
 */
export function replayFromLedger<TContext, I, O>(opts: {
  record: StepRecord;
  step: Step<TContext, I, O>;
  stepCtx: Context<TContext>;
  broadcaster: EventSink | undefined;
  agentName: string;
}): ReplayedStep<O> | undefined {
  const { step, stepCtx, broadcaster, agentName } = opts;
  const { ledger, ledgerKey, inputHash, positionalPath, lane } = opts.record;
  if (!ledger || ledgerKey === undefined || ledger.isEmpty) {
    return undefined;
  }
  const replayed = ledger.take(
    ledgerKey,
    {
      id: step.id,
      kind: step.kind,
      inputHash,
      contextNamespace: stepCtx.contextNamespace,
      namespaceOwner: lane?.namespacePath(),
    },
    positionalPath,
  );
  if (!replayed) {
    return undefined;
  }
  const items = parseRecordedItems(stepCtx, replayed.items ?? []);
  if (!items) {
    return undefined;
  }
  if (replayed.steers) {
    dropReplayedSteers(frameworkCast<Context>(stepCtx), replayed.steers);
  }
  const seq = ledger.sequenceOf(ledgerKey);
  const display = appendReplayed(stepCtx, {
    items,
    displayItems: parseRecordedItems(stepCtx, replayed.displayItems ?? []) ?? [],
    emitted: replayed.streamed ?? [],
    namespaces: replayed.itemNamespaces,
  });
  const namespaceState =
    lane && replayed.namespaceState && seq !== undefined
      ? replayNamespaceState(lane, replayed.namespaceState, seq)
      : undefined;
  emitFrameworkEvent({
    broadcaster,
    agentName,
    eventType: 'step_replayed',
    data: {
      stepId: step.id,
      kind: step.kind,
    },
  });
  return {
    output: frameworkCast<O>(replayed.output),
    runs: replayed.runs,
    restored: [
      display,
      namespaceState,
    ].filter((task) => task !== undefined),
  };
}

//#endregion

//#region Record

/** The ledger entry of a completed step: its output, input hash and the items it appended. */
function entryOf<TContext, I, O>(
  ledgerKey: string,
  { inputHash, lane }: StepRecord,
  {
    step,
    output,
    runs,
    namespaceState,
  }: CompletedStep<TContext, I, O> & Pick<StepLedgerEntry, 'namespaceState'>,
): StepLedgerEntry {
  const items: Item[] = lane?.appendedItems() ?? [];
  const streamed = lane?.emittedIndices() ?? [];
  const itemNamespaces = lane?.itemNamespaces();
  const displayItems = lane?.displayItems();
  return {
    path: ledgerKey,
    stepId: step.id,
    kind: step.kind,
    output,
    inputHash,
    contextNamespace: lane?.contextNamespace,
    ...(namespaceState && {
      namespaceState,
    }),
    ...(items.length > 0
      ? {
          items,
          ...(itemNamespaces?.some((name) => name !== null) && {
            itemNamespaces,
          }),
        }
      : {}),
    ...(streamed.length > 0
      ? {
          streamed,
        }
      : {}),
    ...(displayItems?.length && {
      displayItems,
    }),
    ...(runs === undefined
      ? {}
      : {
          runs,
        }),
    completedAt: new Date().toISOString(),
  };
}

/** True when the step ran in a named context, or a step beneath it did. */
function touchesNamespace(lane: ContextImpl | null): lane is ContextImpl {
  return lane !== null && (lane.contextNamespace !== undefined || !!lane.namespaceStates()?.size);
}

function guardFor(entry: StepLedgerEntry, lane: ContextImpl | null): StorageGuard | undefined {
  return entry.namespaceState || entry.displayItems ? lane?.writerGuard() : undefined;
}

/**
 * A positional record prunes what recorded beneath it. A `key:` record sits at no
 * position, so the rounds and child steps that recorded under this dispatch's path
 * have to be dropped: the step now replays from its key, and nothing reads them.
 */
function coveredPosition({ ledgerKey, positionalPath }: StepRecord): string | undefined {
  return ledgerKey?.startsWith(REPLAY_KEY_PREFIX) ? positionalPath : undefined;
}

/**
 * Record a completed step's output, input hash, and the items it appended, so a resumed
 * run replays this step rather than re-executing it. A no-op without a ledger or ledger
 * key. Only successes reach here — a step that threw skips this call in `execute` and
 * runs again on resume.
 */
export async function recordToLedger<TContext, I, O>(
  record: StepRecord,
  completed: CompletedStep<TContext, I, O>,
): Promise<boolean> {
  const { ledger, ledgerKey, lane, positionalPath } = record;
  lane?.sealNamedState();
  const namespaceState = touchesNamespace(lane) ? await recordNamespaceState(lane) : undefined;
  if (!ledger || ledgerKey === undefined || lane?.namespaceStateMissing()) {
    if (lane && namespaceState) {
      lane.skipNamespaceState();
      await publishNamespaceState(lane, namespaceState);
    }
    if (lane?.contextNamespace !== undefined) {
      await verifyUnrecordedWriter(lane);
    }
    lane?.acceptNamedItems();
    return false;
  }
  const entry = entryOf(ledgerKey, record, {
    ...completed,
    namespaceState,
  });
  const stored = await ledger.record(entry, positionalPath, guardFor(entry, lane));
  const seq = ledger.sequenceOf(ledgerKey);
  if (stored) {
    ledger.parking.recorded();
    lane?.acceptNamedItems();
  }
  if (lane && namespaceState) {
    await publishNamespaceState(lane, namespaceState);
    if (stored && seq !== undefined) {
      markNamespaceState(lane, namespaceState, seq);
    } else {
      lane.skipNamespaceState();
      if (lane.contextNamespace !== undefined) {
        await verifyUnrecordedWriter(lane);
      }
      lane.acceptNamedItems();
    }
  }
  const covered = stored ? coveredPosition(record) : undefined;
  if (covered) {
    await ledger.dropWithin(covered, ledgerKey);
  }
  return stored;
}

//#endregion

//#region Cleanup

/** The recovery resources one attempt's handlers hold until its result is recorded, or it failed. */
export class RecordedCleanups {
  private chain: RecordedCleanup | undefined;

  readonly add = (cleanup: RecordedCleanup): void => {
    const prior = this.chain;
    this.chain = prior
      ? async (stored, failed) => {
          await prior(stored, failed);
          await cleanup(stored, failed);
        }
      : cleanup;
  };

  run(stored: boolean, failed: boolean): Promise<void> | undefined {
    return this.chain?.(stored, failed);
  }

  /** Lets go of what a failed attempt held, so the next one starts with nothing. */
  readonly releaseFailed = async (): Promise<void> => {
    await this.run(false, true);
    this.chain = undefined;
  };
}

//#endregion
