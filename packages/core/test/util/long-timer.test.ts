import { afterEach, describe, expect, it, jest } from 'bun:test';
import { MAX_TIMER_MS, startLongTimer } from '../../src/util/long-timer';

afterEach(() => {
  jest.useRealTimers();
});

describe('startLongTimer', () => {
  it.each([
    0,
    MAX_TIMER_MS - 1,
    MAX_TIMER_MS,
    MAX_TIMER_MS + 1,
    3 * MAX_TIMER_MS,
  ])('fires once, after %d ms and not before', (ms) => {
    jest.useFakeTimers();
    let fired = 0;
    startLongTimer(ms, () => {
      fired += 1;
    });
    if (ms > 0) {
      let left = ms - 1;
      while (left > 0) {
        const step = Math.min(left, MAX_TIMER_MS);
        jest.advanceTimersByTime(step);
        left -= step;
      }
      expect(fired).toBe(0);
    }
    jest.advanceTimersByTime(1);
    expect(fired).toBe(1);
    jest.advanceTimersByTime(MAX_TIMER_MS);
    expect(fired).toBe(1);
  });

  it('does not fire once cancelled, in any stretch', () => {
    jest.useFakeTimers();
    let fired = 0;
    const cancel = startLongTimer(2 * MAX_TIMER_MS, () => {
      fired += 1;
    });
    jest.advanceTimersByTime(MAX_TIMER_MS + 5);
    cancel();
    jest.advanceTimersByTime(MAX_TIMER_MS);
    expect(fired).toBe(0);
  });
});
