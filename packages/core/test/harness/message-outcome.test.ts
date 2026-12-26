/** What the record says has become of a message, which whoever waits for it is told (spec 23a). */

import { describe, expect, it } from 'bun:test';
import { outcomeOf } from '../../src/harness/thread-record';
import type { SessionRecord } from '../../src/runtime/durable/session-store';

const turn = (rest: Partial<NonNullable<SessionRecord['turn']>> = {}) => ({
  executionId: 'e',
  messageIds: [
    'm',
  ],
  ...rest,
});
const kept = [
  {
    id: 'm',
    input: 'm',
    deliveryMode: 'between-rounds' as const,
    enqueuedAt: 1,
  },
];
const status = (of: 'dropped' | 'retry') => [
  {
    id: 'm',
    status: of,
  },
];
const invocation = (rest: { status: 'completed' | 'failed' | 'withdrawn'; text?: string }) => [
  {
    id: 'm',
    fence: 1,
    executionId: 'e',
    revision: 'v1',
    ...rest,
  },
];
const stoppedBy = (reason: string) => ({
  stopped: {
    at: 1,
    reason,
  },
});
const stuck = {
  path: 'p',
  from: '1',
  to: '2',
};

/** The outcome in one word, or the answer. */
function said(record: Partial<SessionRecord> | undefined): string {
  const outcome = outcomeOf(
    record && {
      items: [],
      ...record,
    },
    'm',
  );
  if (outcome instanceof Error) {
    return (
      [
        'stuck',
        'can be sent again',
        'Cancelled',
      ].find((word) => outcome.message.includes(word)) ?? outcome.message
    );
  }
  return outcome === 'waiting' ? outcome : `answer: ${outcome.text}`;
}

describe('what has become of a message', () => {
  it.each([
    [
      'no record',
      undefined,
      'Cancelled',
    ],
    [
      'nothing about it',
      {},
      'Cancelled',
    ],
    [
      'it is kept',
      {
        steers: kept,
      },
      'waiting',
    ],
    [
      'its turn goes on',
      {
        turn: turn(),
      },
      'waiting',
    ],
    [
      'its turn is parked',
      {
        turn: turn({
          parked: {},
        }),
      },
      'waiting',
    ],
    [
      'a turn took it as a steer',
      {
        turn: turn({
          messageIds: [
            'x',
          ],
          takenSteers: [
            'm',
          ],
        }),
      },
      'waiting',
    ],
    [
      'the turn that took it was given up',
      {
        turn: turn({
          messageIds: [
            'x',
          ],
          takenSteers: [
            'm',
          ],
          ...stoppedBy('aborted'),
        }),
        steers: kept,
        unanswered: status('dropped'),
      },
      'Cancelled',
    ],
    [
      'its turn failed',
      {
        turn: turn(stoppedBy('the model is down')),
      },
      'can be sent again',
    ],
    [
      'its turn was aborted',
      {
        turn: turn(stoppedBy('aborted')),
      },
      'Cancelled',
    ],
    [
      'its turn is stuck',
      {
        turn: turn({
          stuck,
        }),
      },
      'stuck',
    ],
    [
      'its stuck turn was aborted',
      {
        turn: turn({
          stuck,
          ...stoppedBy('aborted'),
        }),
      },
      'Cancelled',
    ],
    [
      'it can be sent again',
      {
        unanswered: status('retry'),
      },
      'can be sent again',
    ],
    [
      'it was dropped',
      {
        unanswered: status('dropped'),
      },
      'Cancelled',
    ],
    [
      'a finished turn had it',
      {
        done: [
          {
            messageIds: [
              'm',
            ],
            text: 'yes',
          },
        ],
      },
      'answer: yes',
    ],
    [
      'a finished turn took it as a steer',
      {
        done: [
          {
            messageIds: [
              'x',
            ],
            steers: [
              'm',
            ],
            text: 'yes',
          },
        ],
      },
      'answer: yes',
    ],
    [
      'its invocation is over',
      {
        invocations: invocation({
          status: 'completed',
          text: 'yes',
        }),
      },
      'answer: yes',
    ],
    [
      'its invocation failed',
      {
        invocations: invocation({
          status: 'failed',
        }),
      },
      'can be sent again',
    ],
    [
      'its invocation was withdrawn',
      {
        invocations: invocation({
          status: 'withdrawn',
          text: 'part',
        }),
      },
      'Cancelled',
    ],
  ] satisfies Array<
    [
      string,
      Partial<SessionRecord> | undefined,
      string,
    ]
  >)('when the record says that %s', (_what, record, expected) => {
    expect(said(record)).toBe(expected);
  });
});
