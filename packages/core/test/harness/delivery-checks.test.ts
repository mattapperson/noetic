/** What the checks of `_two-hosts.ts` report. */

import { describe, expect, it } from 'bun:test';
import { DeliveryChecks } from './_delivery-checks';
import type { StoredRecord } from './_stored-thread';
import { RecordSchema } from './_stored-thread';

interface Waiting {
  /** The interrupt is sent once the other turn is on record, not before. */
  readonly isLate?: boolean;
  /** The host had been sent the message of that turn. */
  readonly isOpenHere?: boolean;
  /** That turn has another message too, which the host was not sent. */
  readonly hasMore?: boolean;
  /** An interrupt gave that turn up. */
  readonly isGivenUp?: boolean;
  /** The thread kept the interrupt behind that turn, which a person then ended. */
  readonly isKept?: boolean;
}

/** What is wrong when `stop`, sent to `A0`, replaces the turn of `ask`, which waits. */
function replaced({
  isLate = false,
  isOpenHere = false,
  hasMore = false,
  isGivenUp = false,
  isKept = false,
}: Waiting): string[] {
  const problems: string[] = [];
  const checks = new DeliveryChecks((problem) => problems.push(problem));
  const waiting: StoredRecord = RecordSchema.parse({
    turn: {
      executionId: 'one',
      messageIds: hasMore
        ? [
            'ask',
            'more',
          ]
        : [
            'ask',
          ],
      parked: {
        at: 1,
      },
      ...(isGivenUp && {
        sentAgain: [],
      }),
    },
    steers: isKept
      ? [
          {
            id: 'stop',
          },
        ]
      : [],
  });
  const send = (text: string, mode: 'next-turn' | 'interrupt', host = 'A0'): void =>
    checks.send(
      {
        text,
        host,
        mode,
      },
      undefined,
    );
  send('ask', 'next-turn', isOpenHere ? 'A0' : 'B1');
  if (!isLate) {
    send('stop', 'interrupt');
  }
  checks.observe({
    host: 'B1',
    before: undefined,
    after: waiting,
  });
  if (isLate) {
    send('stop', 'interrupt');
  }
  checks.observe({
    host: 'A0',
    before: waiting,
    after: RecordSchema.parse({
      turn: {
        executionId: 'two',
        messageIds: [
          'stop',
        ],
      },
    }),
  });
  return problems;
}

describe('the check of what an interrupt replaces', () => {
  it('reports a waiting turn that began after the interrupt was sent', () => {
    expect(replaced({})).toEqual([
      'A0 replaced ask with stop, which was sent before that began',
    ]);
    expect(
      replaced({
        isOpenHere: true,
        hasMore: true,
      }),
    ).toEqual([
      'A0 replaced ask,more with stop, which was sent before that began',
    ]);
  });

  it.each([
    {
      isLate: true,
    },
    {
      isOpenHere: true,
    },
    {
      isGivenUp: true,
    },
    {
      isKept: true,
    },
  ] satisfies Waiting[])('takes it for right when the interrupt was meant for it (%o)', (waiting) => {
    expect(replaced(waiting)).toEqual([]);
  });
});

/** What is wrong when `kept`, which the thread has, runs ahead of `stop`, once the turn of `ask` is done. */
function ranAhead({ isLate, hasWaited }: { isLate: boolean; hasWaited: boolean }): string[] {
  const problems: string[] = [];
  const checks = new DeliveryChecks((problem) => problems.push(problem));
  const steers = [
    {
      id: 'kept',
    },
  ];
  const [runs, waits, done, next] = [
    {
      turn: {
        executionId: 'one',
        messageIds: [
          'ask',
        ],
      },
      steers,
    },
    {
      turn: {
        executionId: 'one',
        messageIds: [
          'ask',
        ],
        parked: {
          at: 1,
        },
      },
      steers,
    },
    {
      done: [
        {
          executionId: 'one',
          messageIds: [
            'ask',
          ],
          at: 1,
        },
      ],
      steers,
    },
    {
      turn: {
        executionId: 'two',
        messageIds: [
          'kept',
          'stop',
        ],
      },
    },
  ].map((record) => RecordSchema.parse(record));
  const send = (text: string, mode: 'next-turn' | 'interrupt', host = 'B1'): void =>
    checks.send(
      {
        text,
        host,
        mode,
      },
      undefined,
    );
  const goesTo = (before: StoredRecord | undefined, after: StoredRecord | undefined): void =>
    checks.observe({
      host: 'A0',
      before,
      after,
    });
  send('ask', 'next-turn');
  if (!isLate) {
    send('stop', 'interrupt', 'A0');
  }
  send('kept', 'next-turn');
  goesTo(undefined, runs);
  if (isLate) {
    send('stop', 'interrupt', 'A0');
  }
  if (hasWaited) {
    goesTo(runs, waits);
  }
  goesTo(hasWaited ? waits : runs, done);
  goesTo(done, next);
  return problems;
}

describe('the check that an interrupt goes ahead of what is kept', () => {
  it('takes it for right that one waits its turn which had missed the turn it was for', () => {
    expect(
      ranAhead({
        isLate: false,
        hasWaited: true,
      }),
    ).toEqual([]);
  });

  it.each([
    {
      isLate: true,
      hasWaited: true,
    },
    {
      isLate: false,
      hasWaited: false,
    },
  ])('reports any other that ran behind (%o)', (way) => {
    expect(ranAhead(way)).toEqual([
      'A0 ran the kept kept ahead of the interrupt stop',
    ]);
  });
});

/** What is wrong when `stop`, sent to `A0` as that opens a turn or not, begins one with `messageIds`. */
function stopsKept(messageIds: ReadonlyArray<string>, isOpening = true, isTaken = false): string[] {
  const problems: string[] = [];
  const checks = new DeliveryChecks((problem) => problems.push(problem));
  const ids = (names: ReadonlyArray<string>) =>
    names.map((id) => ({
      id,
    }));
  const keeps = RecordSchema.parse({
    steers: ids([
      'kept',
    ]),
  });
  checks.send(
    {
      text: 'kept',
      host: 'B1',
      mode: 'next-turn',
    },
    undefined,
  );
  checks.send(
    {
      text: 'stop',
      host: 'A0',
      mode: 'interrupt',
    },
    keeps,
  );
  if (isOpening) {
    checks.stopOpening(
      'stop',
      {
        ids: [
          'kept',
        ],
        kept: true,
      },
      keeps,
    );
  }
  checks.observe({
    host: 'A0',
    before: isTaken ? RecordSchema.parse({}) : keeps,
    after: RecordSchema.parse({
      turn: {
        executionId: 'one',
        messageIds,
      },
      steers:
        isTaken || messageIds.includes('kept')
          ? []
          : ids([
              'kept',
            ]),
    }),
  });
  return problems;
}

describe('the check that a kept message whose turn was opening goes ahead of the interrupt', () => {
  it.each([
    [
      [
        'stop',
      ],
    ],
    [
      [
        'stop',
        'kept',
      ],
    ],
  ])('reports a turn of %p', (messageIds) => {
    expect(stopsKept(messageIds)).toEqual([
      'A0 ran stop without kept ahead, whose turn it stopped',
    ]);
  });

  it('takes it for right that the message goes ahead, or that another host took it', () => {
    const inOrder = [
      'kept',
      'stop',
    ];
    expect(stopsKept(inOrder)).toEqual([]);
    expect(
      stopsKept(
        [
          'stop',
        ],
        true,
        true,
      ),
    ).toEqual([]);
  });

  it('is only for a turn that was opening', () => {
    expect(
      stopsKept(
        [
          'stop',
        ],
        false,
      ),
    ).toEqual([]);
    expect(
      stopsKept(
        [
          'kept',
          'stop',
        ],
        false,
      ),
    ).toEqual([
      'A0 ran the kept kept ahead of the interrupt stop',
    ]);
  });
});

/** What is wrong when `A0` runs as `ran` what it, and `B1`, were `sent` in that order, and what was `kept`. */
function ranKept(
  sent: ReadonlyArray<
    [
      host: string,
      text: string,
    ]
  >,
  kept: ReadonlyArray<string>,
  ran: ReadonlyArray<string>,
): string[] {
  const problems: string[] = [];
  const checks = new DeliveryChecks((problem) => problems.push(problem));
  for (const [host, text] of sent) {
    checks.send(
      {
        text,
        host,
        mode: 'next-turn',
      },
      undefined,
    );
  }
  checks.observe({
    host: 'A0',
    before: RecordSchema.parse({
      steers: kept.map((id) => ({
        id,
      })),
    }),
    after: RecordSchema.parse({
      turn: {
        executionId: 'one',
        messageIds: ran,
      },
    }),
  });
  return problems;
}

describe('the check of the order that kept messages run in', () => {
  // `B1` kept `moved` behind `later`, which `A0` was sent after it.
  const KEPT = [
    'later',
    'between',
    'moved',
  ];

  it('takes it for right that one goes ahead of what was sent after it, to any host', () => {
    expect(
      ranKept(
        [
          [
            'A0',
            'moved',
          ],
          [
            'A0',
            'later',
          ],
          [
            'B1',
            'between',
          ],
          [
            'B1',
            'moved',
          ],
        ],
        KEPT,
        [
          'moved',
          'later',
          'between',
        ],
      ),
    ).toEqual([]);
  });

  // A turn began with `between`, and was replaced: `B1` keeps it as it comes there again.
  const ranAfterTurn = (
    ...sent: ReadonlyArray<
      [
        host: string,
        text: string,
      ]
    >
  ): string[] => {
    const problems: string[] = [];
    const checks = new DeliveryChecks((problem) => problems.push(problem));
    const send = (host: string, text: string): void =>
      checks.send(
        {
          text,
          host,
          mode: 'next-turn',
        },
        undefined,
      );
    const turnOf = (executionId: string, messageIds: string[]) => ({
      executionId,
      messageIds,
    });
    send('A0', 'between');
    const first = turnOf('first', [
      'between',
    ]);
    const second = turnOf('second', [
      'stop',
    ]);
    checks.observe({
      host: 'A0',
      before: undefined,
      after: RecordSchema.parse({
        turn: first,
      }),
    });
    for (const [host, text] of sent) {
      send(host, text);
    }
    checks.observe({
      host: 'B1',
      before: RecordSchema.parse({
        turn: first,
      }),
      after: RecordSchema.parse({
        turn: second,
      }),
    });
    checks.observe({
      host: 'A0',
      before: RecordSchema.parse({
        turn: second,
        steers: KEPT.map((id) => ({
          id,
        })),
      }),
      after: RecordSchema.parse({
        turn: turnOf('third', [
          'moved',
          'later',
          'between',
        ]),
      }),
    });
    return problems.filter((problem) => problem.includes('what was kept as'));
  };

  it('counts what a turn had begun with from when it was sent again', () => {
    expect(
      ranAfterTurn(
        [
          'A0',
          'moved',
        ],
        [
          'A0',
          'later',
        ],
        [
          'B1',
          'between',
        ],
        [
          'B1',
          'moved',
        ],
      ),
    ).toEqual([]);
    expect(
      ranAfterTurn(
        [
          'B1',
          'between',
        ],
        [
          'A0',
          'moved',
        ],
        [
          'A0',
          'later',
        ],
        [
          'B1',
          'moved',
        ],
      ),
    ).toEqual([
      'A0 ran what was kept as later,between,moved in the order moved,later,between',
    ]);
  });

  it('reports one that goes ahead of what another host was sent before it', () => {
    expect(
      ranKept(
        [
          [
            'B1',
            'between',
          ],
          [
            'A0',
            'moved',
          ],
          [
            'A0',
            'later',
          ],
          [
            'B1',
            'moved',
          ],
        ],
        KEPT,
        [
          'moved',
          'later',
          'between',
        ],
      ),
    ).toEqual([
      'A0 ran what was kept as later,between,moved in the order moved,later,between',
    ]);
  });

  it('reports one that goes ahead though this host was sent nothing after it', () => {
    expect(
      ranKept(
        [
          [
            'A0',
            'moved',
          ],
          [
            'B1',
            'later',
          ],
          [
            'B1',
            'between',
          ],
          [
            'B1',
            'moved',
          ],
        ],
        KEPT,
        [
          'moved',
          'later',
          'between',
        ],
      ),
    ).toEqual([
      'A0 ran what was kept as later,between,moved in the order moved,later,between',
    ]);
  });
});

describe('the check that a turn which took a steer had the model hear it', () => {
  const said = (...texts: string[]) =>
    texts.map((content) => ({
      role: 'user',
      content,
    }));
  const finishedWith = (...texts: string[]): string[] => {
    const problems: string[] = [];
    new DeliveryChecks((problem) => problems.push(problem)).observe({
      host: 'A0',
      before: RecordSchema.parse({
        items: said('ask', 'steer'),
      }),
      after: RecordSchema.parse({
        items: said(...texts),
        done: [
          {
            executionId: 'one',
            messageIds: [
              'stop',
            ],
            steers: [
              'steer',
            ],
          },
        ],
      }),
    });
    return problems;
  };

  it('reports one that the conversation has from an earlier turn only', () => {
    expect(finishedWith('ask', 'steer', 'stop')).toEqual([
      'A0 answered the steer steer, which the model had only heard before',
    ]);
    expect(finishedWith('ask', 'steer', 'stop', 'steer')).toEqual([]);
  });
});
