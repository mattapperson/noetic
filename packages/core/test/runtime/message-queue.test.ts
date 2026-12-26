import { describe, expect, test } from 'bun:test';
import type { QueuedMessage, QueuedPlain } from '../../src/runtime/message-queue';
import { MessageQueue } from '../../src/runtime/message-queue';
import { inMode } from '../_helpers';

//#region Helpers

function makeMessage(id: string): QueuedMessage {
  return {
    id,
    input: id,
    deliveryMode: 'next-turn',
    options: {},
    enqueuedAt: 0,
  };
}

//#endregion

describe('MessageQueue', () => {
  test('enqueue preserves FIFO order on drainAll', () => {
    const q = new MessageQueue();
    q.enqueue(makeMessage('a'));
    q.enqueue(makeMessage('b'));
    q.enqueue(makeMessage('c'));
    const drained = q.drainAll();
    expect(drained.map((m) => m.id)).toEqual([
      'a',
      'b',
      'c',
    ]);
    expect(q.size).toBe(0);
  });

  test('prepend puts message at the head', () => {
    const q = new MessageQueue();
    q.enqueue(makeMessage('a'));
    q.enqueue(makeMessage('b'));
    q.prepend(makeMessage('head'));
    const drained = q.drainAll();
    expect(drained.map((m) => m.id)).toEqual([
      'head',
      'a',
      'b',
    ]);
  });

  test('peekAll exposes current items without draining', () => {
    const q = new MessageQueue();
    q.enqueue(makeMessage('a'));
    q.enqueue(makeMessage('b'));
    const peeked = q.peekAll();
    expect(peeked.map((m) => m.id)).toEqual([
      'a',
      'b',
    ]);
    expect(q.size).toBe(2);
  });

  test('drainAll on empty returns empty without firing listener', () => {
    const q = new MessageQueue();
    const sizes: number[] = [];
    q.subscribe((s) => sizes.push(s));
    const drained = q.drainAll();
    expect(drained).toEqual([]);
    expect(sizes).toEqual([]);
  });

  test('subscribe fires on enqueue, prepend, and drain with current size', () => {
    const q = new MessageQueue();
    const sizes: number[] = [];
    q.subscribe((s) => sizes.push(s));

    q.enqueue(makeMessage('a'));
    q.enqueue(makeMessage('b'));
    q.prepend(makeMessage('head'));
    q.drainAll();

    expect(sizes).toEqual([
      1,
      2,
      3,
      0,
    ]);
  });

  test('requeue puts missing messages ahead of later ones, behind an interrupt', () => {
    const q = new MessageQueue();
    q.enqueue({
      ...makeMessage('stop'),
      ...inMode('interrupt'),
    });
    q.enqueue(makeMessage('late'));
    q.requeue([
      makeMessage('one'),
      makeMessage('late'),
      makeMessage('two'),
    ]);
    expect(q.peekAll().map((m) => m.id)).toEqual([
      'stop',
      'one',
      'two',
      'late',
    ]);
  });

  test('requeue puts a message that was sent here behind what was sent before it', () => {
    const q = new MessageQueue();
    for (const [at, id] of [
      'first',
      'third',
    ].entries()) {
      q.enqueue({
        ...makeMessage(id),
        sentAs: 2 * at + 1,
      });
    }
    q.requeue(
      [
        makeMessage('elsewhere'),
        makeMessage('second'),
      ],
      new Map([
        [
          'second',
          2,
        ],
      ]),
    );
    expect(q.peekAll().map((m) => m.id)).toEqual([
      'elsewhere',
      'first',
      'second',
      'third',
    ]);
  });

  test('requeue puts the wake of a turn in, though a copy of its message is queued', () => {
    const q = new MessageQueue();
    q.enqueue(makeMessage('ask'));
    const wake = {
      ...makeMessage('ask'),
      resumeId: 'e1',
    };
    for (let i = 0; i < 2; i += 1) {
      q.requeue([
        wake,
      ]);
    }
    expect(q.peekAll().map((m) => m.resumeId)).toEqual([
      'e1',
      undefined,
    ]);
  });

  test('putBack returns messages to the head in order, a repeated one in its first place', () => {
    const q = new MessageQueue();
    const again = {
      ...makeMessage('two'),
      ...inMode('interrupt'),
      joins: 'old',
    };
    q.enqueue(again);
    q.enqueue(makeMessage('late'));
    q.putBack([
      makeMessage('one'),
      {
        ...makeMessage('two'),
        joins: 'new',
      },
    ]);
    expect(q.peekAll().map((m) => m.id)).toEqual([
      'one',
      'two',
      'late',
    ]);
    expect(q.peekAll()[1]).toEqual({
      ...again,
      joins: 'new',
    });
  });

  describe('a message that is queued twice', () => {
    const sending = (
      sentAs: number,
      more: Partial<QueuedPlain> | ReturnType<typeof inMode> = {},
    ): QueuedMessage => ({
      ...makeMessage('one'),
      sentAs,
      ...more,
    });
    const other = {
      ...makeMessage('other'),
      sentAs: 2,
    };
    const waiting = (q: MessageQueue): string[] =>
      q.peekAll().map(({ id, sentAs }) => `${id} ${sentAs}`);
    const doors: Array<
      [
        string,
        (q: MessageQueue, message: QueuedMessage) => void,
      ]
    > = [
      [
        'enqueue',
        (q, message) => q.enqueue(message),
      ],
      [
        'enqueueAll',
        (q, message) =>
          q.enqueueAll([
            message,
            message,
          ]),
      ],
    ];

    test.each(doors)('stays once in its first place, as it was sent, %s', (_name, add) => {
      const q = new MessageQueue();
      q.enqueueAll([
        sending(1),
        other,
      ]);
      add(
        q,
        sending(3, {
          deliveryMode: 'next-item',
        }),
      );
      expect(waiting(q)).toEqual([
        'one 1',
        'other 2',
      ]);
      expect(q.peekAll()[0]?.deliveryMode).toBe('next-turn');
    });

    test('is an interrupt when one of them is', () => {
      const interrupt = {
        ...inMode('interrupt'),
      };
      const q = new MessageQueue();
      q.enqueueAll([
        sending(1),
        other,
      ]);
      q.enqueue(sending(3, interrupt));
      expect(waiting(q)).toEqual([
        'other 2',
        'one 3',
      ]);
      q.enqueue(sending(4));
      q.enqueue(sending(5, interrupt));
      expect(waiting(q)).toEqual([
        'other 2',
        'one 3',
      ]);
    });

    test('goes back once, before what came again meanwhile', () => {
      const q = new MessageQueue();
      q.enqueueAll([
        other,
        sending(3),
      ]);
      q.prepend(sending(1));
      expect(waiting(q)).toEqual([
        'one 1',
        'other 2',
      ]);
      q.requeue([
        sending(1),
        sending(1),
      ]);
      q.putBack([
        sending(1),
        sending(1),
      ]);
      expect(waiting(q)).toEqual([
        'one 1',
        'other 2',
      ]);
    });

    test('waits once as what the record keeps, beside what was sent here and a wake', () => {
      const q = new MessageQueue();
      q.enqueueAll([
        sending(1),
        sending(3, {
          kept: true,
        }),
        sending(0, {
          resumeId: 'turn',
        }),
      ]);
      expect(waiting(q)).toEqual([
        'one 1',
        'one 3',
        'one 0',
      ]);
      q.change(
        ({ sentAs }) => sentAs === 1,
        (message) => ({
          ...message,
          kept: true,
        }),
      );
      expect(waiting(q)).toEqual([
        'one 1',
        'one 0',
      ]);
    });
  });

  test('unsubscribe stops notifications', () => {
    const q = new MessageQueue();
    const sizes: number[] = [];
    const unsub = q.subscribe((s) => sizes.push(s));
    q.enqueue(makeMessage('a'));
    unsub();
    q.enqueue(makeMessage('b'));
    expect(sizes).toEqual([
      1,
    ]);
  });

  test('size reflects post-mutation count', () => {
    const q = new MessageQueue();
    expect(q.size).toBe(0);
    q.enqueue(makeMessage('a'));
    expect(q.size).toBe(1);
    q.drainAll();
    expect(q.size).toBe(0);
  });
});
