/**
 * Keeps a `settle` path that failed as failed when its turn resumes (spec 23a
 * § Failed parallel paths). A `settle` step takes a path's failure as its
 * result, so a turn that parks or restarts before the step completes must not
 * run the failed path, and its side effects, once more.
 */

import type { Context, ExecuteStepFn, NoeticError, Step } from '@noetic-tools/types';
import { frameworkCast, isNoeticError, NoeticErrorImpl } from '@noetic-tools/types';
import { z } from 'zod';
import type { ContextImpl } from '../runtime/context-impl';
import { cassetteTurnOf } from '../runtime/durable/cassette-helpers';
import { hashStepInput } from '../runtime/durable/step-ledger';
import { runStopIn, toNoeticError } from './turn-ending';

//#region Error Encoding

const NOETIC_ERROR = '$noeticError';
const PLAIN_ERROR = '$error';

const EncodedPlainErrorSchema = z.object({
  name: z.string(),
  message: z.string(),
  cause: z.unknown().optional(),
});

/** Errors that hold a live object JSON cannot carry: a path that failed with one runs again. */
class UnrecordableError extends Error {}

function encode(value: unknown): unknown {
  if (isNoeticError(value)) {
    return {
      [NOETIC_ERROR]: encode(value.noeticError),
    };
  }
  if (value instanceof Error) {
    return {
      [PLAIN_ERROR]: {
        name: value.name,
        message: value.message,
        ...(value.cause === undefined
          ? {}
          : {
              cause: encode(value.cause),
            }),
      },
    };
  }
  if (Array.isArray(value)) {
    return value.map(encode);
  }
  if (typeof value === 'object' && value !== null) {
    if ('kind' in value && value.kind === 'model_parse_error') {
      throw new UnrecordableError();
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, field]) => [
        key,
        encode(field),
      ]),
    );
  }
  return value;
}

/** The error `encodeError` wrote, or whatever else `value` holds. */
export function decodeError(value: unknown): unknown {
  return decode(value);
}

function decode(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(decode);
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  if (NOETIC_ERROR in value) {
    return new NoeticErrorImpl(frameworkCast<NoeticError>(decode(value[NOETIC_ERROR])));
  }
  const plain =
    PLAIN_ERROR in value ? EncodedPlainErrorSchema.safeParse(value[PLAIN_ERROR]) : undefined;
  if (plain?.success) {
    const { name, message, cause } = plain.data;
    const error = new Error(
      message,
      cause === undefined
        ? undefined
        : {
            cause: decode(cause),
          },
    );
    error.name = name;
    return error;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => [
      key,
      decode(field),
    ]),
  );
}

/** `error` as JSON, or `undefined` when it cannot be brought back (a live schema, a cycle, a `bigint`). */
export function encodeError(error: NoeticErrorImpl): unknown {
  try {
    return JSON.parse(JSON.stringify(encode(error)));
  } catch {
    return undefined;
  }
}

//#endregion

//#region Records

const REJECTED_PATH_KIND = 'inParallel:rejected';

/** One path of a `settle` step, as its failure is recorded. */
interface FailedPath {
  readonly step: Step;
  readonly ctx: ContextImpl;
  readonly input: unknown;
}

function failureKey(ctx: ContextImpl): string {
  return `${ctx.currentPath()}/!rejected`;
}

function isRecorded({ step, ctx }: FailedPath): boolean {
  // A cassette replays a path's failure itself, by running the path.
  return (
    (step.execution?.durable ?? step.durable) !== false &&
    cassetteTurnOf(frameworkCast<Context>(ctx)) === undefined
  );
}

/** The failure an earlier attempt of this turn recorded for the path, on the same input. */
function recordedFailure(path: FailedPath): NoeticErrorImpl | undefined {
  const { ledger } = path.ctx;
  if (!ledger || ledger.isEmpty || !isRecorded(path)) {
    return undefined;
  }
  const entry = ledger.take(
    failureKey(path.ctx),
    {
      id: path.step.id,
      kind: REJECTED_PATH_KIND,
      inputHash: hashStepInput(path.input),
    },
    path.ctx.currentPath(),
  );
  const error = entry && decode(entry.output);
  return isNoeticError(error) ? error : undefined;
}

/**
 * Records that the path failed. One that was cancelled, or stopped along with its turn,
 * did not.
 */
async function recordFailure(path: FailedPath, thrown: unknown): Promise<void> {
  const error = toNoeticError(thrown, path.step.id);
  if (
    error.kind === 'cancelled' ||
    runStopIn(thrown, frameworkCast<Context>(path.ctx)) ||
    path.ctx.aborted ||
    !path.ctx.ledger ||
    !isRecorded(path)
  ) {
    return;
  }
  const output = encodeError(new NoeticErrorImpl(error));
  if (output === undefined) {
    return;
  }
  // At the path's own position, so the entry carries the connections and effects of its steps.
  await path.ctx.ledger.record(
    {
      path: failureKey(path.ctx),
      stepId: path.step.id,
      kind: REJECTED_PATH_KIND,
      output,
      inputHash: hashStepInput(path.input),
      completedAt: new Date().toISOString(),
    },
    path.ctx.currentPath(),
  );
}

//#endregion

//#region Public API

/**
 * Wraps the `executeStep` a `settle` step runs its paths with: a path that fails
 * is recorded as failed, and one recorded as failed fails again without running.
 */
export function keepFailures(
  executeStep: ExecuteStepFn,
  childContexts: ReadonlyArray<ContextImpl>,
): ExecuteStepFn {
  const children = new Map<Context, ContextImpl>(
    childContexts.map((child) => [
      child,
      child,
    ]),
  );
  return async <TContext, I, O>(
    step: Step<TContext, I, O>,
    input: I,
    childCtx: Context<TContext>,
  ): Promise<O> => {
    const ctx = children.get(frameworkCast<Context>(childCtx));
    if (!ctx) {
      return executeStep<TContext, I, O>(step, input, childCtx);
    }
    const path = {
      step: frameworkCast<Step>(step),
      ctx,
      input,
    };
    const failure = recordedFailure(path);
    if (failure) {
      throw failure;
    }
    // The path runs again, so what an earlier attempt recorded no longer holds.
    await dropFailures([
      ctx,
    ]);
    try {
      return await executeStep<TContext, I, O>(step, input, childCtx);
    } catch (error) {
      await recordFailure(path, error);
      throw error;
    }
  };
}

/** Forgets the recorded failures of paths whose step failed as a whole, so a retry runs them again. */
export async function dropFailures(paths: ReadonlyArray<ContextImpl>): Promise<void> {
  for (const path of paths) {
    await path.ledger?.drop(failureKey(path)).catch(() => undefined);
  }
}

//#endregion
