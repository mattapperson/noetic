/** The longest delay one platform timer takes, about 24.8 days; a longer one fires at once. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

export interface LongTimerOptions {
  /** Let the process exit while the timer is pending. Default false. */
  unref?: boolean;
}

/** Runs `onDue` after `ms`, however long that is, and returns what cancels it. */
export function startLongTimer(
  ms: number,
  onDue: () => void,
  options: LongTimerOptions = {},
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const countDown = (left: number): void => {
    const stretch = Math.min(Math.max(0, left), MAX_TIMER_MS);
    timer = setTimeout(() => {
      if (left > stretch) {
        countDown(left - stretch);
        return;
      }
      onDue();
    }, stretch);
    if (options.unref && typeof timer === 'object' && 'unref' in timer) {
      timer.unref();
    }
  };
  countDown(ms);
  return () => clearTimeout(timer);
}
