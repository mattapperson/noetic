/**
 * The cassette entry of a connection step (spec 39): `call`, `wait` and `verify` look
 * their output up before they resolve a connection, and record it once they succeed.
 */

import type { Context } from '@noetic-tools/types';
import type { CassetteSideChannelSnapshot } from '../runtime/durable/cassette-helpers';
import {
  artifactsOf,
  cassetteCollectorOf,
  cassettePathOf,
  cassetteTurnOf,
  collectCassetteSideChannels,
  createCassetteToolCollector,
  handleCassetteMiss,
  hasCassetteStateMutated,
  isCassetteTainted,
  snapshotCassetteSideChannels,
} from '../runtime/durable/cassette-helpers';
import type {
  CassetteEntry,
  CassetteToolCollector,
  CassetteTurnSession,
} from '../runtime/durable/cassette-policy';
import {
  canonicalizeValue,
  fingerprintRequest,
  persistBlobsInValue,
  restoreBlobsInValue,
} from '../runtime/durable/cassette-policy';

//#region Types

/** Where a step's output is recorded, and the request it answers. */
export interface StepCassette {
  readonly turn: CassetteTurnSession;
  readonly ctx: Context;
  readonly path: string;
  readonly stepId: string;
  readonly kind: 'call' | 'wait' | 'verify';
  /** The canonical request. */
  readonly request: unknown;
}

export interface StepCassetteOptions {
  ctx: Context;
  stepId: string;
  kind: StepCassette['kind'];
  /** The entry's place beneath the step's path. */
  segment: string;
  /** Every connection the step uses, by name. */
  connections: ReadonlyArray<string | undefined>;
  request: unknown;
}

/** What nested steps did beside returning their output, which a replay has to do again. */
export interface SideChannelWatch {
  readonly collector: CassetteToolCollector;
  readonly snapshot: CassetteSideChannelSnapshot;
}

type SideChannels = ReturnType<typeof collectCassetteSideChannels>;

//#endregion

//#region Public API

/**
 * Looks the step up in the cassette. Returns the recorded entry on a hit, and on a miss
 * the cassette to record the live output on. Both are absent outside cassette mode and
 * inside a step or tool that records its nested steps itself.
 *
 * @throws `NoeticErrorImpl` `replay_diverged` when the step may not run live.
 */
export function openStepCassette({
  ctx,
  stepId,
  kind,
  segment,
  connections,
  request,
}: StepCassetteOptions): {
  cassette?: StepCassette;
  recorded?: CassetteEntry;
} {
  const turn = cassetteTurnOf(ctx);
  const collector = cassetteCollectorOf(ctx);
  const stepPath = cassettePathOf(ctx);
  const path = stepPath ? `${stepPath}/${segment}` : segment;
  const names = connections.filter((name): name is string => !!name);
  if (collector) {
    for (const name of names) {
      collector.connections.add(name);
    }
    for (const name of names) {
      turn?.checkStatefulPrefixGuard({
        path,
        stepId,
        connection: name,
      });
    }
    return {};
  }
  if (!turn) {
    return {};
  }
  const cassette: StepCassette = {
    turn,
    ctx,
    path,
    stepId,
    kind,
    request: canonicalizeValue(request),
  };
  const lookup = turn.lookup({
    path,
    stepId,
    kind,
    request: cassette.request,
    tainted: isCassetteTainted(ctx),
  });
  if (lookup.hit) {
    if (stepPath) {
      turn.acceptHoldsOf(stepPath);
    }
    return {
      cassette,
      recorded: lookup.entry,
    };
  }
  handleCassetteMiss({
    turn,
    ctx,
    path,
    stepId,
    reason: lookup.reason,
    expected: lookup.expected,
    actual: cassette.request,
    connections: names,
  });
  return {
    cassette,
  };
}

/** Puts the blobs a recorded output names back into the harness's artifact store. */
export function restoreOutputBlobs({ turn, ctx }: StepCassette, output: unknown): Promise<void> {
  return restoreBlobsInValue({
    storage: turn.manager.storage,
    artifacts: artifactsOf(ctx.harness),
    threadId: turn.threadId,
    value: output,
  });
}

/** Saves the blobs `output` names. An output with a sensitive one must not be recorded. */
export function persistOutputBlobs(
  { turn, ctx }: StepCassette,
  output: unknown,
): Promise<{
  sensitive: boolean;
}> {
  return persistBlobsInValue({
    turn,
    artifacts: artifactsOf(ctx.harness),
    value: output,
  });
}

/** Starts noting what the step's nested steps do. */
export function watchSideChannels({ ctx }: StepCassette): SideChannelWatch {
  const snapshot = snapshotCassetteSideChannels(ctx);
  return {
    snapshot,
    collector: createCassetteToolCollector(ctx),
  };
}

export function sideChannelsOf(ctx: Context, watch: SideChannelWatch): SideChannels {
  return collectCassetteSideChannels({
    ctx,
    snapshot: watch.snapshot,
    collector: watch.collector,
  });
}

/** False when the nested steps did something a replay cannot repeat: the step then always runs live. */
export function keepIfReplayable(
  { turn, ctx, path }: StepCassette,
  watch: SideChannelWatch,
): boolean {
  if (!watch.collector.nonReplayable && !hasCassetteStateMutated(ctx, watch.snapshot)) {
    return true;
  }
  turn.dropSubtree(path, true);
  return false;
}

/** Records the output of a step that ran nested steps, with what those did and used. */
export function recordWithSideChannels(
  cassette: StepCassette,
  { collector }: SideChannelWatch,
  result: {
    output: unknown;
    connections: ReadonlyArray<string>;
    sideChannels: SideChannels;
  },
): void {
  const acpSessions = [
    ...collector.acpSessions,
  ].sort();
  recordOutput(cassette, {
    output: result.output,
    connections: [
      ...new Set([
        ...result.connections,
        ...collector.connections,
      ]),
    ].sort(),
    ...(acpSessions.length > 0 && {
      acpSessions,
    }),
    ...result.sideChannels,
  });
}

export function recordOutput(
  { turn, path, stepId, kind, request }: StepCassette,
  entry: Pick<CassetteEntry, 'output' | 'connections'> & Partial<CassetteEntry>,
): void {
  turn.record({
    path,
    stepId,
    kind,
    request,
    requestHash: fingerprintRequest(request),
    ...entry,
  });
}

//#endregion
