/**
 * Cassette replay coordination for `inParallel` (spec 39):
 * - Records and replays `{ settleOrder, rejectOrder?, outcomes, winner? }` under `<inParallelPath>/order`
 * - Enforces settle-order gating after raw `executeStep` fulfils and before `bridge.settle`
 * - Isolates sibling taint and propagates taint to the parent after `inParallel` settles
 */

import type { Context, ContextData, Step } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import type { ContextImpl } from '../runtime/context-impl';
import {
  cassetteCollectorOf,
  cassettePathOf,
  cassetteTurnOf,
  isCassetteTainted,
  taintCassette,
} from '../runtime/durable/cassette-helpers';
import type { CassetteTurnSession } from '../runtime/durable/cassette-policy';
import {
  canonicalizeValue,
  fingerprintRequest,
  replayDivergedError,
} from '../runtime/durable/cassette-policy';

export type ParallelLegOutcome = 'fulfilled' | 'rejected' | 'cancelled';

export interface ParallelOrderRecord {
  settleOrder: number[];
  rejectOrder?: number[];
  outcomes: ParallelLegOutcome[];
  winner?: number;
}

/** Coordinates settle order on replay, releasing all waiters if any leg taints or rejects. */
export class SettleOrderGate {
  private pos = 0;
  private broken = false;
  private readonly waiters = new Map<number, () => void>();
  private readonly blocked = new Map<number, () => void>();

  constructor(private readonly order: readonly number[]) {}

  /** Calls `callback` if path `index` has to wait here for another path. */
  onBlocked(index: number, callback: () => void): void {
    this.blocked.set(index, callback);
  }

  async waitForTurn(index: number): Promise<void> {
    if (this.broken) {
      return;
    }
    const targetPos = this.order.indexOf(index);
    if (targetPos === -1 || targetPos <= this.pos) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.waiters.set(index, resolve);
      this.blocked.get(index)?.();
    });
  }

  advance(index: number): void {
    if (this.broken) {
      return;
    }
    const targetPos = this.order.indexOf(index);
    if (targetPos === this.pos) {
      this.pos += 1;
      this.wakeNext();
    }
  }

  releaseAll(): void {
    if (this.broken) {
      return;
    }
    this.broken = true;
    for (const wake of this.waiters.values()) {
      wake();
    }
    this.waiters.clear();
  }

  private wakeNext(): void {
    while (this.pos < this.order.length) {
      const nextIdx = this.order[this.pos]!;
      const wake = this.waiters.get(nextIdx);
      if (wake) {
        this.waiters.delete(nextIdx);
        wake();
        return;
      }
      break;
    }
  }
}

export interface ParallelCassetteController {
  readonly turn: CassetteTurnSession;
  readonly path: string;
  readonly stepId: string;
  readonly request: unknown;
  readonly recorded: ParallelOrderRecord | undefined;
  readonly gate: SettleOrderGate | undefined;
  readonly settleOrder: number[];
  readonly rejectOrder: number[];
  readonly outcomes: ParallelLegOutcome[];
  winner?: number;
  noteFulfilled(index: number): void;
  noteRejected(index: number, isCancelled: boolean): void;
  noteWinner(index: number): void;
  finalize(parentCtx: Context, childContexts: readonly ContextImpl[]): void;
}

export function openParallelCassette(params: {
  ctx: Context<ContextData>;
  stepId: string;
  mode: 'all' | 'race' | 'settle';
  concurrency: number;
  paths: readonly Step<unknown, unknown, unknown>[];
  childContexts: readonly ContextImpl[];
  /** Per path, the indices of the paths it depends on, when any path declares some. */
  dependsOn: ReadonlyArray<ReadonlyArray<number> | undefined> | undefined;
  /** Whether the path at one execution-path segment runs after the one at another. */
  waitsFor: (segment: string, on: string) => boolean;
}): ParallelCassetteController | undefined {
  const { ctx, stepId, mode, concurrency, paths, childContexts, dependsOn } = params;
  const turn = cassetteTurnOf(ctx);
  if (!turn || cassetteCollectorOf(ctx)) {
    return undefined;
  }

  const stepPath = cassettePathOf(ctx);
  const path = stepPath ? `${stepPath}/order` : 'order';
  const request = canonicalizeValue({
    mode,
    concurrency,
    pathIds: paths.map((p) => p.id),
    ...(dependsOn && {
      dependsOn: dependsOn.map((dependencies) => dependencies ?? null),
    }),
  });

  const lookup = turn.lookup({
    path,
    stepId,
    kind: 'inParallel_order',
    request,
    tainted: isCassetteTainted(ctx),
  });

  let recorded: ParallelOrderRecord | undefined;
  if (lookup.hit) {
    recorded = frameworkCast<ParallelOrderRecord>(lookup.entry.output);
  } else {
    if (turn.strict) {
      throw turn.latchStrict(
        replayDivergedError({
          threadId: turn.threadId,
          path,
          stepId,
          reason: lookup.reason === 'tainted' ? 'missing' : lookup.reason,
          ...(lookup.expected !== undefined && {
            diff: {
              expected: lookup.expected,
              actual: request,
            },
          }),
        }),
      );
    }
    taintCassette(ctx, {
      path,
      stepId,
      reason: lookup.reason,
      expected: lookup.expected,
      actual: request,
    });
    for (const child of childContexts) {
      child.cassetteTainted = true;
    }
  }

  const gate = recorded ? new SettleOrderGate(recorded.settleOrder) : undefined;
  turn.registerActiveParallel(stepPath, params.waitsFor);
  const settleOrder: number[] = [];
  const rejectOrder: number[] = [];
  const outcomes: ParallelLegOutcome[] = new Array<ParallelLegOutcome>(paths.length).fill(
    'cancelled',
  );

  return {
    turn,
    path,
    stepId,
    request,
    recorded,
    gate,
    settleOrder,
    rejectOrder,
    outcomes,
    noteFulfilled(index: number) {
      outcomes[index] = 'fulfilled';
      settleOrder.push(index);
    },
    noteRejected(index: number, isCancelled: boolean) {
      const actualOutcome: ParallelLegOutcome = isCancelled ? 'cancelled' : 'rejected';
      outcomes[index] = actualOutcome;
      if (!isCancelled) {
        rejectOrder.push(index);
      }
      if (!recorded || recorded.outcomes[index] !== actualOutcome) {
        gate?.releaseAll();
      }
    },
    noteWinner(index: number) {
      this.winner = index;
    },
    finalize(parentCtx: Context, children: readonly ContextImpl[]) {
      turn.unregisterActiveParallel(stepPath);
      gate?.releaseAll();
      let anyTainted = !recorded;
      for (const child of children) {
        if (child.cassetteTainted) {
          anyTainted = true;
        }
      }
      if (anyTainted) {
        taintCassette(parentCtx);
      }
      if (anyTainted && !turn.strict) {
        for (let i = 0; i < children.length; i++) {
          const dropRaceLoser = mode === 'race' && this.winner !== undefined && i !== this.winner;
          if (outcomes[i] === 'cancelled' || dropRaceLoser) {
            turn.dropSubtree(children[i]!.currentPath());
            if (dropRaceLoser) {
              outcomes[i] = 'cancelled';
            }
          }
        }
        const record: ParallelOrderRecord = {
          settleOrder,
          ...(rejectOrder.length > 0 && {
            rejectOrder,
          }),
          outcomes,
          ...(this.winner !== undefined && {
            winner: this.winner,
          }),
        };
        turn.record({
          path,
          stepId,
          kind: 'inParallel_order',
          request,
          requestHash: fingerprintRequest(request),
          output: record,
        });
      }
    },
  };
}
