import type {
  Context,
  SpawnedSubprocess,
  StorageAdapter,
  SubprocessHandle,
} from '@noetic-tools/types';
import {
  frameworkCast,
  isNoeticConfigError,
  NoeticErrorImpl,
  SubprocessLaunchError,
} from '@noetic-tools/types';
import { ContextImpl } from '../runtime/context-impl';
import { StepIntent } from '../runtime/durable/step-intent';
import { commandLaunchers } from '../util/workflow-command';
import { keepPosition, pendingEntryKey, positionOfKeyed, runRootOf } from './connection-steps';
import type { RecordedCleanup, StepKindScope } from './step-scope';

interface StepLaunchOptions<TContext> {
  scope: StepKindScope<TContext>;
  stepId: string;
  slot: 'subprocess' | 'command';
  external: boolean;
}

/** The stored intent of a durable step's launch, when it writes one or may find one. */
function launchIntent<TContext>({
  scope,
  slot,
  external,
}: StepLaunchOptions<TContext>): StepIntent | undefined {
  const { stepCtx: ctx, ledgerKey } = scope;
  const ledger = ctx instanceof ContextImpl ? ctx.ledger : undefined;
  const storage = frameworkCast<{
    config?: {
      storage?: StorageAdapter;
    };
  }>(ctx.harness).config?.storage;
  if (!storage || !ledger || ledgerKey === undefined) {
    return undefined;
  }
  if (!external && !ledger.mayHavePending) {
    return undefined;
  }
  return new StepIntent(
    storage,
    pendingEntryKey(runRootOf(frameworkCast<Context>(ctx)).id, `${ledgerKey}/${slot}`),
    ledger,
  );
}

function causeOf(cause: unknown): {
  cause?: Error;
} {
  return cause === undefined
    ? {}
    : {
        cause: cause instanceof Error ? cause : new Error(String(cause)),
      };
}

/** Keep a dispatch until its result lands. A refusal disarms the intent. */
export function stepLaunch<TContext>(opts: StepLaunchOptions<TContext>) {
  const { scope, stepId, slot, external } = opts;
  const { stepCtx: ctx } = scope;
  const pending = launchIntent(opts);
  const saved = external ? pending : undefined;
  const unknown = (cause?: unknown) =>
    new NoeticErrorImpl({
      kind: 'subprocess_outcome_unknown',
      stepId,
      ...causeOf(cause),
    });
  let checked = false;
  let sent = false;
  let cleanup = false;
  let isOver = false;
  const intent = {
    kind: slot,
    stepId,
    position:
      scope.ledgerKey === undefined
        ? undefined
        : positionOfKeyed(frameworkCast<Context>(ctx), scope.ledgerKey),
  };
  async function check(): Promise<void> {
    const left = checked ? null : ((await pending?.read()) ?? null);
    if (pending && left !== null) {
      await keepPosition(pending, left, intent.position);
      throw unknown();
    }
    checked = true;
  }
  return {
    check,
    canRetry: () => !sent,
    async send(
      spawn: () => Promise<SpawnedSubprocess>,
      preLaunch = () => true,
    ): Promise<SpawnedSubprocess> {
      if (!external) {
        return spawn();
      }
      if (sent) {
        throw unknown();
      }
      await check();
      await saved?.write(intent);
      if (ctx.aborted) {
        await saved?.clear();
        throw new NoeticErrorImpl({
          kind: 'cancelled',
          reason: ctx.abortReason ?? 'context aborted',
        });
      }
      sent = true;
      isOver = false;
      if (saved && !cleanup) {
        cleanup = true;
        scope.onRecorded(releaseIntent(saved, intent, () => isOver));
      }
      try {
        const spawned = await spawn();
        return {
          ...spawned,
          settled: spawned.settled.then(
            (handle) => {
              isOver = true;
              if (slot === 'command' && exitedWithFailure(handle)) {
                sent = false;
              }
              return handle;
            },
            (error: unknown) => {
              throw unknown(error);
            },
          ),
        };
      } catch (error) {
        if (preLaunch() && refusedLaunch(error)) {
          await saved?.clear();
          sent = false;
          throw error;
        }
        throw unknown(error);
      }
    },
  };
}

/** A command that ran to a failing exit code: its outcome is known, so it may run again. */
function exitedWithFailure(handle: SubprocessHandle): boolean {
  return handle.status === 'failed' && typeof handle.metadata?.exitCode === 'number';
}

/**
 * Clears the intent once the step's result is stored. When what was launched has ended and
 * the step failed, says so in it; unwritten, the outcome only counts as unknown.
 */
function releaseIntent(saved: StepIntent, intent: object, isOver: () => boolean): RecordedCleanup {
  return async (stored, failed) => {
    if (stored) {
      await saved.clear().catch(() => undefined);
      return;
    }
    if (failed && isOver()) {
      await saved
        .write({
          ...intent,
          failed: true,
        })
        .catch(() => undefined);
    }
  };
}

function refusedLaunch(error: unknown): boolean {
  return (
    error instanceof SubprocessLaunchError ||
    (isNoeticConfigError(error) &&
      (error.code === 'SUBPROCESS_RUNS_NO_STEPS' || error.code === 'SUBPROCESS_CANNOT_END_INPUT'))
  );
}

/** Bind a document command's launch to the step that owns its result. */
export async function withCommandLauncher<T>(
  ctx: Context,
  launch: ReturnType<typeof stepLaunch>,
  run: () => Promise<T>,
): Promise<T> {
  commandLaunchers.set(ctx, {
    spawn: (adapter, request) => launch.send(() => adapter.spawn(request)),
    canRetry: launch.canRetry,
  });
  try {
    return await run();
  } finally {
    commandLaunchers.delete(ctx);
  }
}
