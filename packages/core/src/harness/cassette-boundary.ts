/** One model call, or one round of it, on the cassette (spec 39). */

import type { Context, RoundUsage } from '@noetic-tools/types';
import {
  cassetteCollectorOf,
  cassetteTurnOf,
  handleCassetteMiss,
  isCassetteTainted,
} from '../runtime/durable/cassette-helpers';
import type { CassetteTurnSession } from '../runtime/durable/cassette-policy';
import { fingerprintRequest } from '../runtime/durable/cassette-policy';

//#region Types

/** The cassette turn a context records into. */
export interface ActiveCassette {
  ctx: Context;
  turn: CassetteTurnSession;
}

/** What tells one recorded answer from another. */
interface BoundaryKey {
  path: string;
  /** Where an older cassette can have the answer, when it has none at `path`. */
  olderPath?: string;
  stepId: string;
  kind: 'callModel' | 'model_round' | 'layer-call';
  /** The canonical request, which a recorded answer must have been given to. */
  request: unknown;
}

/** An answer, as the cassette keeps it. */
interface BoundaryAnswer {
  output: unknown;
  usage?: RoundUsage;
  cost?: number;
}

//#endregion

//#region Public API

/** The cassette `ctx` records into, or none: cassette mode is off, or a tool call is being captured whole. */
export function activeCassetteOf(ctx: Context | undefined): ActiveCassette | undefined {
  const turn = ctx && cassetteTurnOf(ctx);
  if (!turn || cassetteCollectorOf(ctx)) {
    return undefined;
  }
  return {
    ctx,
    turn,
  };
}

export class CassetteBoundary {
  constructor(
    private readonly cassette: ActiveCassette,
    private readonly key: BoundaryKey,
  ) {}

  /**
   * The recorded answer, or undefined when the call has to run live.
   *
   * @throws NoeticError `replay_diverged` for a miss in strict mode.
   */
  replay(): Pick<BoundaryAnswer, 'output'> | undefined {
    const { ctx, turn } = this.cassette;
    const { path, stepId, request } = this.key;
    const { olderPath } = this.key;
    const lookupAt = (at: string) =>
      turn.lookup({
        ...this.key,
        path: at,
        tainted: isCassetteTainted(ctx),
      });
    const own = lookupAt(path);
    const older =
      !own.hit && own.reason === 'missing' && olderPath !== undefined
        ? lookupAt(olderPath)
        : undefined;
    const lookup = older?.hit ? older : own;
    if (lookup.hit) {
      return {
        output: lookup.entry.output,
      };
    }
    handleCassetteMiss({
      turn,
      ctx,
      path,
      stepId,
      reason: lookup.reason,
      expected: lookup.expected,
      actual: request,
    });
    return undefined;
  }

  record({ output, usage, cost }: BoundaryAnswer): void {
    const { path, stepId, kind, request } = this.key;
    this.cassette.turn.record({
      path,
      stepId,
      kind,
      request,
      requestHash: fingerprintRequest(request),
      output,
      usage,
      cost,
    });
  }
}

//#endregion
