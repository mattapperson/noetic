// What a caller waiting for a response gets when the host sets messages aside.

import { describe, expect, it } from 'bun:test';
import { NoeticErrorImpl } from '@noetic-tools/types';
import { AgentHarness } from '../../src/harness/agent-harness';
import { hasMessage } from '../../src/harness/session';
import type { QueuedMessage } from '../../src/runtime/message-queue';
import { SessionRunner } from '../../src/runtime/session-runner';
import { inMode } from '../_helpers';

function message(id: string): QueuedMessage {
  return {
    id,
    input: id,
    deliveryMode: 'next-turn',
    options: {},
    enqueuedAt: 0,
  };
}

/** Answers each message with its id, fails 'fail', and sets 'aside' aside once `open()` is called. */
function makeRunner() {
  const harness = new AgentHarness({
    name: 'runner',
    params: {},
  });
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let current = '';
  const deliveries: string[][] = [];
  const runner = new SessionRunner({
    threadId: 't',
    agentName: 'runner',
    createContext: async (messages) => {
      current = messages[0]?.id ?? '';
      deliveries.push(messages.map(({ id }) => id));
      if (current === 'aside') {
        reached.resolve();
        await gate.promise;
        return undefined;
      }
      return {
        ctx: harness.createContext(),
        messages,
        items: [],
      };
    },
    runTurn: async () => {
      if (current === 'fail') {
        throw new Error('it failed');
      }
      return current;
    },
  });
  return {
    runner,
    deliveries,
    reached: reached.promise,
    open: gate.resolve,
  };
}

describe('SessionRunner messages set aside', () => {
  it('rejects a waiter with the error of the last turn', async () => {
    const { runner, reached, open } = makeRunner();
    runner.enqueue(message('fail'));
    await expect(runner.getAgentResponse()).rejects.toThrow('it failed');
    runner.enqueue(message('aside'));
    await reached;
    const asked = runner.getAgentResponse();
    open();
    await expect(asked).rejects.toThrow('it failed');
  });

  it('leaves a waiter to the message queued behind them', async () => {
    const { runner, reached, open } = makeRunner();
    runner.enqueue(message('first'));
    expect((await runner.getAgentResponse()).text).toBe('first');
    runner.enqueue(message('aside'));
    await reached;
    runner.enqueue(message('new'));
    const asked = runner.getAgentResponse();
    open();
    expect((await asked).text).toBe('new');
  });
});

describe('SessionRunner turns that an interrupt found opening', () => {
  /** What opens after `opening`, when an interrupt ended that and `then` happens before it is over. */
  async function openedNext(
    opening: QueuedMessage,
    then: (runner: SessionRunner) => void,
  ): Promise<ReadonlyArray<QueuedMessage> | undefined> {
    const harness = new AgentHarness({
      name: 'runner',
      params: {},
    });
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const deliveries: Array<ReadonlyArray<QueuedMessage>> = [];
    const runner = new SessionRunner({
      threadId: 't',
      agentName: 'runner',
      createContext: async (messages) => {
        deliveries.push(messages);
        if (deliveries.length === 1) {
          reached.resolve();
          await gate.promise;
          throw new NoeticErrorImpl({
            kind: 'cancelled',
            reason: 'interrupt',
          });
        }
        return {
          ctx: harness.createContext(),
          messages,
          items: [],
        };
      },
      runTurn: async () => 'ok',
    });
    runner.enqueue(opening);
    await reached.promise;
    runner.enqueue({
      ...message('of-bob'),
      options: {
        resourceId: 'bob',
      },
    });
    runner.queue.prepend({
      ...message('stop'),
      ...inMode('interrupt'),
    });
    void runner.abort('interrupt', {
      interrupt: 'stop',
    });
    then(runner);
    gate.resolve();
    await runner.whenIdle();
    return deliveries[1];
  }
  const refuse = (runner: SessionRunner): void => {
    runner.queue.take(({ id }) => id === 'stop');
  };

  it('start with the interrupt, which has what was said of kept steers', async () => {
    const next = await openedNext(
      {
        ...message('of-alice'),
        options: {
          keptSteers: 'drop',
        },
      },
      () => undefined,
    );
    expect(next?.map(({ id, joins }) => `${id} ${joins}`)).toEqual([
      'of-alice stop',
      'stop undefined',
      'of-bob undefined',
    ]);
    expect(next?.[1]?.options.keptSteers).toBe('drop');
  });

  it('start as they were when the interrupt was refused, and nothing of theirs goes to who waits behind', async () => {
    const next = await openedNext(
      {
        ...message('of-alice'),
        options: {
          resourceId: 'alice',
          keptSteers: 'drop',
        },
      },
      refuse,
    );
    expect(
      next?.map(({ id, joins, options }) => [
        id,
        joins,
        options,
      ]),
    ).toEqual([
      [
        'of-alice',
        undefined,
        {
          resourceId: 'alice',
          keptSteers: 'drop',
        },
      ],
      [
        'of-bob',
        undefined,
        {
          resourceId: 'bob',
        },
      ],
    ]);
  });

  it('bring back the turn that they were bringing back when the interrupt was refused', async () => {
    const next = await openedNext(
      {
        ...message('m-1'),
        input: [],
        resumeId: 'e-1',
      },
      refuse,
    );
    expect(next?.map(({ id, resumeId }) => `${id} ${resumeId}`)).toEqual([
      'm-1 e-1',
    ]);
  });
});

describe('SessionRunner deliveries', () => {
  it('takes a message with nothing in it by itself, and those around it together', async () => {
    const { runner, deliveries, reached, open } = makeRunner();
    runner.enqueue(message('aside'));
    await reached;
    for (const id of [
      'a',
      'b',
      'blank',
      'c',
      'd',
    ]) {
      runner.enqueue({
        ...message(id),
        input: id === 'blank' ? [] : id,
      });
    }
    open();
    await runner.whenIdle();
    expect(deliveries.slice(1)).toEqual([
      [
        'a',
        'b',
      ],
      [
        'blank',
      ],
      [
        'c',
        'd',
      ],
    ]);
  });

  it('keeps a copy that was sent after an interrupt that waits, as its turn begins and rests', async () => {
    const { runner, reached, open } = makeRunner();
    runner.enqueue(message('aside'));
    await reached;
    // The harness has taken the `own` that was sent first off the queue as it was sent again.
    const sent = [
      {
        ...message('by'),
        ...inMode('interrupt'),
      },
      message('own'),
      message('other'),
    ];
    for (const [at, one] of sent.entries()) {
      runner.enqueue({
        ...one,
        sentAs: at + 2,
      });
    }
    const queued = (): string[] =>
      runner.queue.peekAll().map(({ id, sentAs }) => `${id} ${sentAs}`);
    runner.claim('execution', [
      'own',
    ]);
    expect(queued()).toEqual([
      'by 2',
      'own 3',
      'other 4',
    ]);
    // As the turn parks or is cut, what was sent after the interrupt waits behind it: storage would
    // take the second for a copy, and a turn woken elsewhere would take the last.
    const staying = (ownIds: string[]): Array<number | undefined> =>
      [
        ...runner.staysQueued(ownIds),
      ].map(({ sentAs }) => sentAs);
    expect(
      staying([
        'own',
      ]),
    ).toEqual([
      2,
      3,
      4,
    ]);
    // An interrupt that is one of the turn's own replaces nothing.
    runner.claim('execution', [
      'own',
      'by',
    ]);
    expect(queued()).toEqual([
      'by 2',
      'other 4',
    ]);
    // What was sent after such a one is kept in storage with the turn.
    expect(
      staying([
        'own',
        'by',
      ]),
    ).toEqual([
      2,
    ]);
    open();
    await runner.whenIdle();
  });

  it('has every message of its turn once that is on record, and no other copy of one', async () => {
    const { runner, reached, open } = makeRunner();
    runner.enqueue({
      ...message('aside'),
      kept: true,
    });
    await reached;
    for (const id of [
      'aside',
      'other',
      'before',
    ]) {
      runner.enqueue(message(id));
    }
    runner.enqueue({
      ...message('aside'),
      ...inMode('interrupt'),
    });
    // The wake of a turn that is gone, which is no copy of the message whose id it has.
    runner.enqueue({
      ...message('other'),
      resumeId: 'gone',
    });
    runner.enqueue(message('since'));
    // The turn also takes one that was not in its delivery, but not one sent since it was given up.
    runner.claim(
      'execution',
      [
        'before',
        'aside',
        'since',
      ],
      [
        'since',
      ],
    );
    expect(runner.queue.peekAll().map(({ id, deliveryMode }) => `${id} ${deliveryMode}`)).toEqual([
      'other next-turn',
      'aside interrupt',
      'since next-turn',
    ]);
    expect(runner.isRunning('before')).toBe(true);
    expect(hasMessage(runner, 'aside')).toBe(true);
    open();
    await runner.whenIdle();
  });

  it('has a queued message, but not one that storage still has', async () => {
    const { runner, reached, open } = makeRunner();
    runner.enqueue(message('aside'));
    await reached;
    runner.enqueue(message('sent'));
    runner.enqueue({
      ...message('resumed'),
      resumeId: 'execution',
    });
    runner.enqueue({
      ...message('kept'),
      kept: true,
    });
    expect(
      [
        'aside',
        'sent',
        'resumed',
        'kept',
      ].filter((id) => hasMessage(runner, id)),
    ).toEqual([
      'aside',
      'sent',
    ]);
    open();
    await runner.whenIdle();
  });
});
