import { describe, expect, it } from 'bun:test';
import type { FunctionCallItem, Item } from '@noetic-tools/types';
import { createMessage } from '@noetic-tools/types';
import { unansweredCalls, withEveryCallAnswered } from '../../src/util/answered-calls';
import { isNotRun, notRunResult } from '../../src/util/not-run';
import { storageOf } from '../harness/_worker';

const call: FunctionCallItem = {
  type: 'function_call',
  id: 'fc_1',
  callId: 'call_1',
  name: 'pay',
  arguments: '{}',
  status: 'completed',
};

describe('a result that says a call was not run', () => {
  it('names the call, and tells the model that it can ask again', () => {
    expect(notRunResult(call)).toEqual({
      id: 'not-run-call_1',
      type: 'function_call_output',
      status: 'incomplete',
      callId: 'call_1',
      output:
        'Not run: the turn was cut off before it started. Ask for it again if it is still needed.',
    });
  });

  it('is still told apart after JSON', () => {
    expect(isNotRun(JSON.parse(JSON.stringify(notRunResult(call))))).toBe(true);
  });

  it.each([
    'plain',
    'swap',
    'guarded',
  ] as const)('is still told apart after storage (%s)', async (kind) => {
    const storage = storageOf(kind);
    await storage.set('item', notRunResult(call));
    const read = await storage.get<ReturnType<typeof notRunResult>>('item');
    expect(read && isNotRun(read)).toBe(true);
  });

  it.each([
    [
      'the result of a tool',
      {
        id: crypto.randomUUID(),
        status: 'completed',
      },
    ],
    [
      'the same text from a tool',
      {
        id: crypto.randomUUID(),
      },
    ],
    [
      'the id of another call',
      {
        id: 'not-run-call_2',
      },
    ],
    [
      'the id on a result that is complete',
      {
        status: 'completed',
      },
    ],
    [
      'the id on another kind of item',
      {
        type: 'function_call',
      },
    ],
  ])('is not taken for one: %s', (_what, other) => {
    expect(
      isNotRun({
        ...notRunResult(call),
        ...other,
      }),
    ).toBe(false);
  });

  it('is not what a call that may have run, or was cancelled, is answered with', async () => {
    for (const mayHaveBegun of [
      true,
      false,
    ]) {
      const [, result] = await withEveryCallAnswered(
        [
          call,
        ],
        async () => mayHaveBegun,
      );
      expect(result && isNotRun(result)).toBe(false);
    }
  });
});

describe('unansweredCalls', () => {
  const later = {
    ...call,
    id: 'fc_2',
  };
  const result = (id: string): Item => ({
    type: 'function_call_output',
    id,
    callId: call.callId,
    status: 'completed',
    output: 'ok',
  });

  it.each([
    [
      'an earlier call, when only the later one with its id has a result',
      [
        call,
        createMessage('again', 'user'),
        later,
        result('a'),
      ],
      [
        call,
      ],
    ],
    [
      'the later call, when only the earlier one has a result',
      [
        call,
        result('a'),
        later,
      ],
      [
        later,
      ],
    ],
    [
      'neither of two calls of one round with one id that have a result each',
      [
        call,
        later,
        result('a'),
        result('b'),
      ],
      [],
    ],
  ])('has %s', (_what, items, open) => {
    expect(unansweredCalls(items)).toEqual(open);
  });
});
