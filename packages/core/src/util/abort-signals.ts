/** Waiting on, and following, abort signals. */

/** How long an agent may take, after an abort, to answer what it was asked before it is given up. */
export const ABORT_ANSWER_MS = 5e3;

/** A signal of its own that aborts with another one until it stops following it. */
export interface FollowingSignal {
  readonly signal: AbortSignal;
  /** Abort it, whatever it follows. */
  stop(): void;
  release(): void;
}

/** Follow `source`, except when it aborts for a reason in `ignored`. */
export function followAbort(
  source: AbortSignal | undefined,
  ignored: readonly string[] = [],
): FollowingSignal {
  const controller = new AbortController();
  const onAbort = (): void => {
    if (!ignored.includes(source?.reason)) {
      controller.abort(source?.reason);
    }
  };
  if (source?.aborted) {
    onAbort();
  }
  source?.addEventListener('abort', onAbort, {
    once: true,
  });
  return {
    signal: controller.signal,
    stop: () => controller.abort(),
    release: () => source?.removeEventListener('abort', onAbort),
  };
}

/**
 * `answer`, or undefined when it is still outstanding `graceMs` after `signal`
 * aborted. An answer that comes after that is dropped, a rejection too.
 */
export async function answeredBeforeAbort<T>(
  answer: Promise<T>,
  signal: AbortSignal | undefined,
  graceMs: number,
): Promise<
  | {
      value: T;
    }
  | undefined
> {
  const gaveUp = Promise.withResolvers<undefined>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = (): void => {
    timer = setTimeout(() => gaveUp.resolve(undefined), graceMs);
  };
  if (signal?.aborted) {
    onAbort();
  }
  signal?.addEventListener('abort', onAbort, {
    once: true,
  });
  try {
    return await Promise.race([
      answer.then((value) => ({
        value,
      })),
      gaveUp.promise,
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
