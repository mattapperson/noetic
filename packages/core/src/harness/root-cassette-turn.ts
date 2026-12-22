/** The cassette turn a root `run()` opens for itself, when no session turn already has one (spec 39). */

import type { Context } from '@noetic-tools/types';
import { frameworkCast, isNoeticError, NoeticConfigError } from '@noetic-tools/types';
import type { CassetteManager, CassetteTurnSession } from './deps/runtime';
import { ContextImpl, laneBase } from './deps/runtime';

//#region Public API

export class RootCassetteTurn {
  private closed = false;

  private constructor(
    private readonly manager: CassetteManager,
    private readonly turn: CassetteTurnSession,
  ) {}

  /**
   * Open the turn a run on `ctx` records into. Undefined, with nothing to wait
   * for, when the run records into a turn already open or into none.
   *
   * @throws NoeticConfigError `CASSETTE_CONCURRENT_ROOT` when the thread has
   *   another run in flight.
   */
  static open(
    manager: CassetteManager | undefined,
    ctx: Context,
  ): Promise<RootCassetteTurn> | undefined {
    if (!manager || !(ctx instanceof ContextImpl) || ctx.cassetteCollector) {
      return undefined;
    }
    const existingTurn = manager.activeTurnOf(ctx.threadId);
    if (existingTurn && existingTurn === ctx.cassetteTurn) {
      return undefined;
    }
    const activeRoot = manager.activeRootOf(ctx.threadId);
    if (existingTurn || (activeRoot && activeRoot !== ctx.id)) {
      throw new NoeticConfigError({
        code: 'CASSETTE_CONCURRENT_ROOT',
        message: `Thread '${ctx.threadId}' already has an active root run in cassette mode.`,
        hint: 'Await the first harness.run() on this threadId before starting another root run on the same threadId.',
      });
    }
    return RootCassetteTurn.begin(manager, ctx);
  }

  private static async begin(
    manager: CassetteManager,
    ctx: ContextImpl,
  ): Promise<RootCassetteTurn> {
    const turn = await manager.openTurn({
      threadId: ctx.threadId,
      messageCount: 1,
      rootContextId: ctx.id,
    });
    const base = frameworkCast<ContextImpl>(laneBase(ctx));
    frameworkCast<{
      cassetteTurn?: CassetteTurnSession;
    }>(base).cassetteTurn = turn;
    base.cassetteTainted = false;
    return new RootCassetteTurn(manager, turn);
  }

  async commit(): Promise<void> {
    await this.turn.commit();
    this.close('committed');
  }

  /** Close the turn of a run that threw `error`, and return the error the run fails with. */
  fail(error: unknown): unknown {
    if (this.closed) {
      return error;
    }
    const strictError =
      isNoeticError(error) && error.noeticError.kind === 'replay_diverged'
        ? error
        : this.turn.latchedStrictError;
    // `run()` directly rejects its returned promise, so the caller observes the error;
    // do not queue it in `unobservedStrictErrors` or `close()` would rethrow it.
    this.close('failed');
    return strictError ?? error;
  }

  /** Close the turn if neither `commit` nor `fail` could. */
  abandon(): void {
    if (!this.closed) {
      this.close('failed');
    }
  }

  private close(outcome: 'committed' | 'failed'): void {
    this.manager.closeTurn(this.turn.threadId, outcome);
    this.closed = true;
  }
}

//#endregion
