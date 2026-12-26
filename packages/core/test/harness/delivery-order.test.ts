/** The order in which a turn takes its messages. See specs/23-durable-execution § A message for a parked thread. */

import { describe, expect, it } from 'bun:test';
import type { DeliveryMode } from '@noetic-tools/types';
import type { QueuedMessage } from '../../src/runtime/message-queue';
import { orderDelivery } from '../../src/runtime/message-queue';
import { inMode } from '../_helpers';

let sent = 0;

function message(
  id: string,
  deliveryMode: DeliveryMode = 'next-turn',
  before?: ReadonlyArray<string>,
): QueuedMessage {
  sent += 1;
  return {
    id,
    input: id,
    ...inMode(deliveryMode),
    options: {},
    enqueuedAt: 0,
    sentAs: sent,
    before,
  };
}

const idsOf = (messages: ReadonlyArray<QueuedMessage>): string[] => messages.map(({ id }) => id);

/** Orders `delivered` with the messages kept under `kept`, one that is delivered too as that entry. */
function order(
  delivered: ReadonlyArray<QueuedMessage>,
  {
    kept = [],
    keptHere = [],
    ofTurn = [],
  }: {
    kept?: ReadonlyArray<QueuedMessage>;
    /** Those of them that this harness kept as they were sent to it. */
    keptHere?: ReadonlyArray<QueuedMessage>;
    ofTurn?: ReadonlyArray<string>;
  } = {},
): {
  messages: string[];
  later: string[];
} {
  const { messages, later } = orderDelivery({
    delivered,
    kept: kept.map((stored) => delivered.find(({ id }) => id === stored.id) ?? stored),
    keptAs: new Map(
      keptHere.map(({ id, sentAs = 0 }) => [
        id,
        sentAs,
      ]),
    ),
    ofTurn,
  });
  return {
    messages: idsOf(messages),
    later: idsOf(later),
  };
}

describe('the order of a delivery', () => {
  it('leaves messages as they came when the thread keeps none', () => {
    expect(
      order([
        message('one'),
        message('now', 'interrupt'),
        message('two'),
      ]),
    ).toEqual({
      messages: [
        'one',
        'now',
        'two',
      ],
      later: [],
    });
  });

  it('puts what the thread kept ahead of what was sent after it', () => {
    expect(
      order(
        [
          message('new'),
          message('two'),
        ],
        {
          kept: [
            message('one'),
            message('two'),
            message('three'),
          ],
        },
      ).messages,
    ).toEqual([
      'one',
      'two',
      'three',
      'new',
    ]);
  });

  it('keeps the order in which messages were sent whose opening an interrupt ended', () => {
    const [first, steer, now] = [
      message('first'),
      message('left'),
      message('now', 'interrupt'),
    ];
    const joins = now.id;
    expect(
      order(
        [
          {
            ...steer,
            sentAs: undefined,
            joins,
          },
          {
            ...first,
            joins,
          },
          {
            ...now,
            ended: [
              'left',
              'first',
            ],
          },
        ],
        {
          kept: [
            steer,
          ],
          keptHere: [
            steer,
          ],
        },
      ).messages,
    ).toEqual([
      'first',
      'left',
      'now',
    ]);
  });

  for (const { what, names, expected } of [
    {
      what: 'takes a steer kept behind such a message ahead of the interrupt only with one sent after it',
      names: [
        's1',
        'next',
        's2',
      ],
      expected: 'elsewhere,s1,next,now,s2',
    },
    {
      what: 'leaves steers that were kept behind such a message behind the interrupt',
      names: [
        's1',
        's2',
      ],
      expected: 'elsewhere,now,s1,s2',
    },
  ]) {
    it(what, () => {
      const elsewhere = message('elsewhere');
      const here = names.map((id) => message(id, id === 'next' ? 'next-turn' : 'between-rounds'));
      const steers = here.filter(({ id }) => id !== 'next');
      const now = message('now', 'interrupt');
      const opening = [
        elsewhere,
        ...here,
      ].map((each) => ({
        ...each,
        joins: now.id,
      }));
      const delivered = [
        ...opening,
        {
          ...now,
          ended: idsOf(opening),
        },
      ];
      const { messages } = order(delivered, {
        kept: [
          elsewhere,
          ...steers,
        ],
        keptHere: steers,
      });
      expect(messages.join()).toBe(expected);
    });
  }

  it('takes an interrupt once whose opening another one ended', () => {
    const one = message('one');
    const left = message('left');
    const [first, last] = [
      message('first', 'interrupt'),
      message('last', 'interrupt'),
    ];
    const joins = last.id;
    expect(
      order(
        [
          {
            ...one,
            joins,
          },
          {
            ...first,
            joins,
            ended: [
              'one',
            ],
          },
          last,
        ],
        {
          kept: [
            one,
            left,
          ],
        },
      ).messages,
    ).toEqual([
      'one',
      'first',
      'last',
    ]);
  });

  it('puts one that was sent before a kept one ahead of all that was kept from there on', () => {
    expect(
      order(
        [
          message('own', 'next-turn', [
            'two',
          ]),
        ],
        {
          kept: [
            message('one'),
            message('two'),
            message('three'),
          ],
        },
      ).messages,
    ).toEqual([
      'one',
      'own',
      'two',
      'three',
    ]);
  });

  it('puts a kept steer ahead when nothing shows that it was sent after the rest', () => {
    expect(
      order(
        [
          message('one'),
          message('steer', 'between-rounds'),
          message('two'),
        ],
        {
          kept: [
            message('steer', 'between-rounds'),
          ],
        },
      ).messages,
    ).toEqual([
      'steer',
      'one',
      'two',
    ]);
  });

  it('puts a message ahead of a kept steer that was sent here after it, wherever the queue has them', () => {
    const one = message('one');
    const steer = message('steer', 'between-rounds');
    const again = message('two');
    expect(
      order(
        [
          steer,
          again,
          one,
        ],
        {
          kept: [
            message('elsewhere'),
            steer,
          ],
          keptHere: [
            steer,
          ],
        },
      ).messages,
    ).toEqual([
      'elsewhere',
      'one',
      'steer',
      'two',
    ]);
  });

  it('has kept steers keep their order', () => {
    const [first, second] = [
      message('first', 'between-rounds'),
      message('second', 'between-rounds'),
    ];
    expect(
      order(
        [
          second,
          first,
        ],
        {
          kept: [
            first,
            second,
          ],
        },
      ).messages,
    ).toEqual([
      'first',
      'second',
    ]);
  });

  it('puts a steer that was kept before a kept message ahead of what was sent after that', () => {
    expect(
      order(
        [
          message('new'),
          message('steer', 'between-rounds'),
        ],
        {
          kept: [
            message('steer', 'between-rounds'),
            message('one'),
          ],
        },
      ).messages,
    ).toEqual([
      'steer',
      'one',
      'new',
    ]);
  });

  for (const names of [
    [
      'start',
      'kept',
      'now',
    ],
    [
      'kept',
      'start',
      'now',
    ],
  ]) {
    it(`leaves the messages of the turn on record in front, from ${names.join()}`, () => {
      const delivered = names.map((id) => message(id, id === 'now' ? 'interrupt' : 'next-turn'));
      expect(
        order(delivered, {
          kept: [
            message('kept'),
          ],
          ofTurn: [
            'start',
          ],
        }),
      ).toEqual({
        messages: [
          'start',
          'now',
          'kept',
        ],
        later: [],
      });
    });
  }

  it('leaves one of that turn in front that was sent before an interrupt which the queue put first', () => {
    const start = message('start');
    const again = [
      message('now', 'interrupt'),
      start,
    ];
    const ofTurn = [
      'start',
    ];
    expect(
      order(again, {
        ofTurn,
      }).messages,
    ).toEqual([
      'start',
      'now',
    ]);
    // It did not come again: a turn elsewhere took the very message that the thread kept.
    const [now] = again;
    expect(
      order(
        [
          now ?? start,
          {
            ...start,
            stored: Promise.resolve(true),
          },
        ],
        {
          ofTurn,
        },
      ).messages,
    ).toEqual([
      'now',
      'start',
    ]);
  });

  it('takes one of that turn that comes behind the interrupt for a new one', () => {
    expect(
      order(
        [
          message('now', 'interrupt'),
          message('start'),
        ],
        {
          ofTurn: [
            'start',
          ],
        },
      ).messages,
    ).toEqual([
      'now',
      'start',
    ]);
  });

  it('has an interrupt leave what was kept, and what was sent after that wait behind it', () => {
    expect(
      order(
        [
          message('first', 'next-turn', [
            'one',
          ]),
          message('new'),
          message('steer', 'between-rounds'),
          message('now', 'interrupt'),
        ],
        {
          kept: [
            message('one'),
            message('two'),
          ],
        },
      ),
    ).toEqual({
      messages: [
        'now',
        'first',
        'steer',
      ],
      later: [
        'new',
      ],
    });
  });
});
