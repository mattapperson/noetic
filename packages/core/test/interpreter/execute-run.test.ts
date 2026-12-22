import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ContextData } from '@noetic-tools/context';
import type { Context, StepRunCode } from '@noetic-tools/types';
import { isNoeticError, NoeticErrorImpl } from '@noetic-tools/types';
import { executeRunCode } from '../../src/interpreter/execute-run-code';
import { ContextImpl } from '../../src/runtime/context-impl';
import { makeMockContext, makeMockHarness } from '../_helpers';

const mockCtx: Context = makeMockContext();

// Safety net: ensure setTimeout is always restored
const _originalSetTimeout = globalThis.setTimeout;
afterEach(() => {
  globalThis.setTimeout = _originalSetTimeout;
});

/** Set in the test that intercepts: other test files leave timers of their own running. */
const intercepting = new AsyncLocalStorage<true>();

/** Patch setTimeout to capture this test's delay values and execute its callbacks instantly. */
function interceptDelays(): {
  delays: number[];
  restore: () => void;
} {
  const delays: number[] = [];
  // Wrap the original to intercept delay values while preserving the full overloaded signature
  const handler: ProxyHandler<typeof setTimeout> = {
    apply(_target, thisArg, argsList: unknown[]) {
      if (!intercepting.getStore()) {
        return Reflect.apply(_originalSetTimeout, thisArg, argsList);
      }
      const delay = argsList[1];
      if (typeof delay === 'number' && delay > 0) {
        delays.push(delay);
      }
      argsList[1] = 1;
      return Reflect.apply(_originalSetTimeout, thisArg, argsList);
    },
  };
  globalThis.setTimeout = new Proxy(_originalSetTimeout, handler);
  intercepting.enterWith(true);
  return {
    delays,
    restore: () => {
      intercepting.disable();
      globalThis.setTimeout = _originalSetTimeout;
    },
  };
}

describe('executeRunCode', () => {
  it('calls execute function and returns output', async () => {
    const s: StepRunCode<ContextData, string, number> = {
      kind: 'runCode',
      id: 'test',
      execute: async (input) => input.length,
    };
    const result = await executeRunCode(s, 'hello', mockCtx);
    expect(result).toBe(5);
  });

  it('passes context to execute function', async () => {
    let receivedCtx: Context | undefined;
    const s: StepRunCode<ContextData, string, string> = {
      kind: 'runCode',
      id: 'test',
      execute: async (input, ctx) => {
        receivedCtx = ctx;
        return input;
      },
    };
    await executeRunCode(s, 'test', mockCtx);
    expect(receivedCtx).toBe(mockCtx);
  });

  it('throws step_failed on error without retry', async () => {
    const s: StepRunCode<ContextData, string, string> = {
      kind: 'runCode',
      id: 'failing',
      execute: async () => {
        throw new Error('boom');
      },
    };
    try {
      await executeRunCode(s, 'test', mockCtx);
      expect.unreachable('should have thrown');
    } catch (e) {
      assert(isNoeticError(e));
      const oe = e.noeticError;
      assert(oe.kind === 'step_failed');
      expect(oe.stepId).toBe('failing');
      expect(oe.cause.message).toBe('boom');
      expect(oe.retriesExhausted).toBe(false);
    }
  });

  it('retries with fixed backoff', async () => {
    const { delays, restore } = interceptDelays();

    let attempts = 0;
    const s: StepRunCode<ContextData, string, string> = {
      kind: 'runCode',
      id: 'retry-test',
      execute: async (_input) => {
        attempts++;
        if (attempts < 3) {
          throw new Error('not yet');
        }
        return 'success';
      },
      retry: {
        maxAttempts: 3,
        backoff: 'fixed',
        initialDelay: 10,
      },
    };
    try {
      const result = await executeRunCode(s, 'test', mockCtx);
      expect(result).toBe('success');
      expect(attempts).toBe(3);
      // Fixed backoff: all delays should be 10
      expect(delays).toEqual([
        10,
        10,
      ]);
    } finally {
      restore();
    }
  });

  it('retries with exponential backoff and exhausts', async () => {
    const { delays, restore } = interceptDelays();
    let attempts = 0;
    const s: StepRunCode<ContextData, string, string> = {
      kind: 'runCode',
      id: 'exhaust-test',
      execute: async () => {
        attempts++;
        throw new Error('always fails');
      },
      retry: {
        maxAttempts: 3,
        backoff: 'exponential',
        initialDelay: 10,
      },
    };
    try {
      await executeRunCode(s, 'test', mockCtx);
      expect.unreachable('should have thrown');
    } catch (e) {
      assert(isNoeticError(e));
      const oe = e.noeticError;
      assert(oe.kind === 'step_failed');
      expect(oe.retriesExhausted).toBe(true);
      expect(attempts).toBe(3);
      expect(delays).toEqual([
        10,
        20,
      ]);
    } finally {
      restore();
    }
  });

  it('caps exponential backoff delay at maxDelay', async () => {
    const { delays, restore } = interceptDelays();

    let attempts = 0;
    const s: StepRunCode<ContextData, string, string> = {
      kind: 'runCode',
      id: 'cap-test',
      execute: async () => {
        attempts++;
        if (attempts < 5) {
          throw new Error('fail');
        }
        return 'ok';
      },
      retry: {
        maxAttempts: 5,
        backoff: 'exponential',
        initialDelay: 100,
        maxDelay: 500,
      },
    };
    try {
      await executeRunCode(s, 'test', mockCtx);
    } finally {
      restore();
    }
    // Delays: 100, 200, 400, 500 (capped from 800)
    for (const d of delays) {
      expect(d).toBeLessThanOrEqual(500);
    }
    expect(delays.length).toBeGreaterThan(0);
    expect(delays).toEqual([
      100,
      200,
      400,
      500,
    ]);
  });

  it('defaults maxDelay to 30000', async () => {
    // With exponential backoff, delay = 100 * 2^attempt
    // For attempt 9: 100 * 512 = 51200, should be capped at 30000
    const { delays, restore } = interceptDelays();

    let attempts = 0;
    const s: StepRunCode<ContextData, string, string> = {
      kind: 'runCode',
      id: 'default-cap-test',
      execute: async () => {
        attempts++;
        if (attempts < 11) {
          throw new Error('fail');
        }
        return 'ok';
      },
      retry: {
        maxAttempts: 11,
        backoff: 'exponential',
        initialDelay: 100,
      },
    };
    try {
      await executeRunCode(s, 'test', mockCtx);
    } finally {
      restore();
    }
    for (const d of delays) {
      expect(d).toBeLessThanOrEqual(30_000);
    }
    expect(delays.length).toBeGreaterThan(0);
  });

  it('retries with linear backoff', async () => {
    const { delays, restore } = interceptDelays();

    let attempts = 0;
    const s: StepRunCode<ContextData, string, string> = {
      kind: 'runCode',
      id: 'linear-test',
      execute: async () => {
        attempts++;
        if (attempts < 3) {
          throw new Error('not yet');
        }
        return 'ok';
      },
      retry: {
        maxAttempts: 3,
        backoff: 'linear',
        initialDelay: 10,
      },
    };
    try {
      const result = await executeRunCode(s, 'test', mockCtx);
      expect(result).toBe('ok');
      expect(attempts).toBe(3);
      // Linear backoff: delay = initialDelay * attempt
      expect(delays).toEqual([
        10,
        20,
      ]);
    } finally {
      restore();
    }
  });

  describe('cancellation (not retriable)', () => {
    it('rethrows cancelled immediately without consuming retry attempts', async () => {
      const ctx = new ContextImpl({
        harness: makeMockHarness(),
      });
      let attempts = 0;
      const s: StepRunCode<ContextData, string, string> = {
        kind: 'runCode',
        id: 'cancel-test',
        execute: async () => {
          attempts++;
          throw new NoeticErrorImpl({
            kind: 'cancelled',
            reason: 'user dismissed dialog',
          });
        },
        retry: {
          maxAttempts: 3,
          backoff: 'fixed',
          initialDelay: 1,
        },
      };
      try {
        await executeRunCode(s, 'test', ctx);
        expect.unreachable('should have thrown');
      } catch (e) {
        assert(isNoeticError(e));
        const oe = e.noeticError;
        assert(oe.kind === 'cancelled');
        expect(oe.reason).toBe('user dismissed dialog');
      }
      expect(attempts).toBe(1);
      expect(ctx.itemLog.items).toHaveLength(0);
    });

    it('throws cancelled before re-executing when the context aborts between attempts', async () => {
      const ctx = new ContextImpl({
        harness: makeMockHarness(),
      });
      let attempts = 0;
      const s: StepRunCode<ContextData, string, string> = {
        kind: 'runCode',
        id: 'abort-between',
        execute: async () => {
          attempts++;
          // Simulate an abort arriving while the first attempt is failing.
          ctx.abort('shutting down');
          throw new Error('transient');
        },
        retry: {
          maxAttempts: 3,
          backoff: 'fixed',
          initialDelay: 1,
        },
      };
      try {
        await executeRunCode(s, 'test', ctx);
        expect.unreachable('should have thrown');
      } catch (e) {
        assert(isNoeticError(e));
        const oe = e.noeticError;
        assert(oe.kind === 'cancelled');
        expect(oe.reason).toBe('shutting down');
      }
      // The second attempt never ran — the top-of-attempt abort check fired.
      expect(attempts).toBe(1);
      expect(ctx.itemLog.items).toHaveLength(0);
    });
  });

  describe('retry attempt boundaries (maxAttempts = 3)', () => {
    function failUntil(succeedOnAttempt: number): {
      step: StepRunCode<ContextData, string, string>;
      attempts: () => number;
    } {
      let attempts = 0;
      return {
        step: {
          kind: 'runCode',
          id: `boundary-${succeedOnAttempt}`,
          execute: async () => {
            attempts++;
            if (attempts < succeedOnAttempt) {
              throw new Error('not yet');
            }
            return 'ok';
          },
          retry: {
            maxAttempts: 3,
            backoff: 'fixed',
            initialDelay: 1,
          },
        },
        attempts: () => attempts,
      };
    }

    it('succeeds on attempt N-1 (2 of 3)', async () => {
      const { step: s, attempts } = failUntil(2);
      expect(await executeRunCode(s, 'test', mockCtx)).toBe('ok');
      expect(attempts()).toBe(2);
    });

    it('succeeds on attempt N (3 of 3)', async () => {
      const { step: s, attempts } = failUntil(3);
      expect(await executeRunCode(s, 'test', mockCtx)).toBe('ok');
      expect(attempts()).toBe(3);
    });

    it('fails when success would come on attempt N+1 (4 of 3)', async () => {
      const { step: s, attempts } = failUntil(4);
      try {
        await executeRunCode(s, 'test', mockCtx);
        expect.unreachable('should have thrown');
      } catch (e) {
        assert(isNoeticError(e));
        const oe = e.noeticError;
        assert(oe.kind === 'step_failed');
        expect(oe.retriesExhausted).toBe(true);
      }
      expect(attempts()).toBe(3);
    });
  });

  it('wraps non-Error throws in NoeticErrorImpl', async () => {
    const s: StepRunCode<ContextData, string, string> = {
      kind: 'runCode',
      id: 'string-throw',
      execute: async () => {
        throw 'string error';
      },
    };
    try {
      await executeRunCode(s, 'test', mockCtx);
      expect.unreachable('should have thrown');
    } catch (e) {
      assert(isNoeticError(e));
      expect(e.noeticError.kind).toBe('step_failed');
    }
  });
});
