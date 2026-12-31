/**
 * Request timeouts that can be paused. A person may take hours to answer a
 * question, and the request it interrupts must not time out meanwhile, so the
 * session keeps its own timers instead of the SDK's.
 */

import { SdkError, SdkErrorCode } from '@modelcontextprotocol/client';

//#region Types

/** One request's timer. */
export interface Deadline {
  /** Aborts when the time is up or the caller's own signal does. */
  readonly signal: AbortSignal;
  /** Stops the timer. */
  clear(): void;
}

interface Timer {
  start(): void;
  stop(): void;
}

//#endregion

//#region Public API

/** The timers of one session's requests, which stop together while anything holds them paused. */
export class Deadlines {
  private readonly timers = new Set<Timer>();
  private holds = 0;

  /** Starts a timer for a request, or holds it still while the session is paused. */
  open(ms: number, signal?: AbortSignal): Deadline {
    const expired = new AbortController();
    let left = ms;
    let since = 0;
    let handle: ReturnType<typeof setTimeout> | undefined;
    const timer: Timer = {
      start: () => {
        since = Date.now();
        handle = setTimeout(() => {
          this.timers.delete(timer);
          expired.abort(
            new SdkError(SdkErrorCode.RequestTimeout, 'Request timed out', {
              timeout: ms,
            }),
          );
        }, left);
      },
      stop: () => {
        clearTimeout(handle);
        left = Math.max(0, left - (Date.now() - since));
      },
    };
    this.timers.add(timer);
    if (this.holds === 0) {
      timer.start();
    }
    return {
      signal:
        signal === undefined
          ? expired.signal
          : AbortSignal.any([
              signal,
              expired.signal,
            ]),
      clear: () => {
        clearTimeout(handle);
        this.timers.delete(timer);
      },
    };
  }

  /** Stops every timer, those started later included, until the returned function is called. */
  pause(): () => void {
    this.holds += 1;
    if (this.holds === 1) {
      for (const timer of this.timers) {
        timer.stop();
      }
    }
    let held = true;
    return () => {
      if (!held) {
        return;
      }
      held = false;
      this.holds -= 1;
      if (this.holds > 0) {
        return;
      }
      for (const timer of this.timers) {
        timer.start();
      }
    };
  }
}

//#endregion
