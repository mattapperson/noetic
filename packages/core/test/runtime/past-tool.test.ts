import { describe, expect, it } from 'bun:test';
import type { NoeticError } from '@noetic-tools/types';
import { NoeticErrorImpl } from '@noetic-tools/types';
import { isPastTool } from '../../src/runtime/past-tool';
import { setHarnessInternals } from '../../src/util/harness-internals';

const OWN = 'own';

const closing = {};
setHarnessInternals(closing, {
  closing: true,
});

const endsTurn = (error: NoeticError, isOnRecord = false, harness: object = closing): boolean =>
  isPastTool(new NoeticErrorImpl(error), {
    harness,
    isOnRecord,
    executionIds: [
      undefined,
      OWN,
    ],
  });

/** Errors that name the execution they are of. */
const OF: Record<string, (executionId: string) => NoeticError> = {
  turn_stuck: (executionId) => ({
    kind: 'turn_stuck',
    executionId,
    path: '/a#0',
    from: '1',
    to: '2',
  }),
  lease_lost: (executionId) => ({
    kind: 'lease_lost',
    executionId,
    term: 1,
    reason: 'taken',
  }),
  ledger_write_failed: (executionId) => ({
    kind: 'ledger_write_failed',
    executionId,
    path: '/a#0',
    cause: new Error('full'),
  }),
  'connection_outcome_unknown of a changed call': (executionId) => ({
    kind: 'connection_outcome_unknown',
    connection: 'bank',
    op: 'pay',
    key: `${executionId}:tool:code-1`,
    changed: {
      sent: 1,
      now: 2,
    },
  }),
};

describe('what is no result of a tool', () => {
  it.each(Object.keys(OF))('is %s, of its own execution only', (kind) => {
    expect(
      [
        OWN,
        'other',
        `${OWN}-other`,
      ].map((id) => {
        const error = OF[kind]?.(id);
        return error && endsTurn(error);
      }),
    ).toEqual([
      true,
      false,
      false,
    ]);
  });

  it('is a lost connection when the next harness goes on', () => {
    const lost: NoeticError = {
      kind: 'connection_unavailable',
      connection: 'bank',
      reason: 'the harness closed',
    };
    expect(endsTurn(lost)).toBe(false);
    expect(endsTurn(lost, true)).toBe(true);
    expect(endsTurn(lost, true, {})).toBe(false);
  });
});
