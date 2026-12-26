import { describe, expect, it } from 'bun:test';
import type { FunctionCallItem, Item } from '@noetic-tools/types';
import { createMessage, frameworkCast } from '@noetic-tools/types';
import { withLateResultsTold, withResultsInPlace } from '../../src/runtime/late-results';
import { notRunResult } from '../../src/util/not-run';

const call = (id = 'fc_1'): FunctionCallItem => ({
  type: 'function_call',
  id,
  callId: 'p1',
  name: 'pay',
  arguments: '{}',
  status: 'completed',
});
const result = (id: string, output: unknown = 'paid'): Item =>
  frameworkCast<Item>({
    type: 'function_call_output',
    id,
    callId: 'p1',
    output,
    status: 'completed',
  });
const told = (id: string, output = 'paid', before = 'it was recorded as not run'): Item => ({
  id,
  type: 'message',
  role: 'user',
  status: 'completed',
  content: [
    {
      type: 'input_text',
      text: `A result for the call pay (p1) came after ${before}: ${output}`,
    },
  ],
});

describe('withLateResultsTold', () => {
  const cut = [
    call(),
    notRunResult(call()),
  ];

  it('tells each result that comes later in a message with its id', () => {
    expect(
      withLateResultsTold([
        ...cut,
        result('a'),
        result('b'),
      ]),
    ).toEqual([
      ...cut,
      told('a'),
      told('b'),
    ]);
  });

  it('looks at the conversation that the items go behind', () => {
    expect(
      withLateResultsTold(
        [
          result('a'),
        ],
        cut,
      ),
    ).toEqual([
      told('a'),
    ]);
  });

  it('tells a result of the caller for a call that is nowhere in a message too', () => {
    expect(
      withLateResultsTold(
        [
          result('a'),
        ],
        [],
      ),
    ).toEqual([
      {
        ...createMessage('A result for a call that is not in this conversation (p1): paid', 'user'),
        id: 'a',
      },
    ]);
  });

  it('leaves the result of a call that comes with it', () => {
    const items = [
      call(),
      result('a'),
    ];
    expect(withLateResultsTold(items, [])).toEqual(items);
  });

  it('shows an output that is not text as JSON', () => {
    const output = [
      {
        type: 'input_text',
        text: 'paid',
      },
    ];
    expect(
      withLateResultsTold(
        [
          result('a', output),
        ],
        cut,
      ),
    ).toEqual([
      told('a', JSON.stringify(output)),
    ]);
  });

  it.each([
    'ok',
    'Skipped: a new message arrived before this tool call ran.',
    'Interrupted while it was running. It may have taken effect.',
  ])('says of a call with another result that it came after that: %p', (output) => {
    const [, , late] = withLateResultsTold([
      call(),
      result('first', output),
      result('a'),
    ]);
    expect(late).toEqual(told('a', 'paid', 'another was recorded'));
  });

  it('counts no call that an earlier round left open', () => {
    expect(
      withLateResultsTold([
        call('fc_0'),
        createMessage('again', 'user'),
        call(),
        result('first'),
        result('a'),
      ]).at(-1),
    ).toEqual(told('a', 'paid', 'another was recorded'));
  });

  it('changes nothing the second time', () => {
    const once = withLateResultsTold([
      ...cut,
      result('a'),
    ]);
    expect(withLateResultsTold(once)).toEqual(once);
  });

  it.each([
    [
      'the first result of a call',
      [
        call(),
        result('a'),
      ],
    ],
    [
      'the result of a later call with the same id',
      [
        ...cut,
        call('fc_2'),
        result('a'),
      ],
    ],
    [
      'a result for each of two calls with one id',
      [
        call(),
        call('fc_2'),
        result('a'),
        result('b'),
      ],
    ],
    [
      'the result of another call',
      [
        ...cut,
        frameworkCast<Item>({
          ...result('a'),
          callId: 'p2',
        }),
      ],
    ],
    [
      'a result whose call is not there, when those are kept',
      [
        notRunResult(call()),
        result('a'),
      ],
    ],
    [
      'messages',
      [
        ...cut,
        createMessage('hello', 'user'),
      ],
    ],
  ])('leaves %s as it is', (_what, items) => {
    expect(
      withLateResultsTold(items, [], {
        isLoneKept: true,
      }),
    ).toEqual(items);
  });
});

describe('withResultsInPlace', () => {
  const cut = [
    call(),
    notRunResult(call()),
  ];

  it('gives a call the result that came ahead of it', () => {
    expect(
      withResultsInPlace(
        [
          result('a'),
          ...cut,
        ],
        [],
      ),
    ).toEqual([
      call(),
      result('a'),
    ]);
  });

  it('leaves a result that comes behind the call', () => {
    const items = [
      ...cut,
      result('a'),
    ];
    expect(withResultsInPlace(items, [])).toEqual(items);
  });

  it('leaves a result for an earlier call with the same id', () => {
    const items = [
      result('a'),
      call('fc_2'),
      notRunResult(call('fc_2')),
    ];
    expect(
      withResultsInPlace(items, [
        call(),
      ]),
    ).toEqual(items);
  });

  it('takes no earlier message for the result of a second call with the same id', () => {
    const cutAgain = [
      call('fc_2'),
      notRunResult(call('fc_2')),
    ];
    const behind = withLateResultsTold([
      result('a'),
    ]);
    // Without a call since, the message is about this one.
    expect(withResultsInPlace(cutAgain, behind)).not.toEqual(cutAgain);
    expect(
      withResultsInPlace(cutAgain, [
        ...behind,
        call(),
        result('b', 'ok'),
      ]),
    ).toEqual(cutAgain);
  });

  it('leaves a call with a result of its own', () => {
    const items = [
      result('a'),
      call(),
      result('b', 'ok'),
    ];
    expect(withResultsInPlace(items, [])).toEqual(items);
  });
});
