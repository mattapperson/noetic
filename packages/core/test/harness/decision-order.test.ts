/**
 * A decision sent with a message, or beside one, never makes a thread wait for the
 * turn it resumes (spec 08 § Sessions and the Message Queue).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import {
  allow,
  durable,
  park,
  sentTexts,
  stopServers,
  THREAD,
  twoHolds,
  userText,
  within,
} from './_two-holds';

afterEach(stopServers);

describe('a decision sent with a message', () => {
  it('lets a tool of the turn it resumes send to its own thread', async () => {
    const { runs, open } = twoHolds((harness) => harness.execute('progress', THREAD));
    const harness = open(durable());
    await park(harness);
    await harness.execute(allow('a'), THREAD);
    await within(
      harness.execute(
        [
          allow('b'),
          userText('also do X'),
        ],
        THREAD,
      ),
      'execute()',
    );
    await within(harness.waitForIdle(), 'the thread');
    expect(runs.toSorted()).toEqual([
      'a',
      'b',
    ]);
  });

  it('does not hold up an interrupt while the turn it resumes runs', async () => {
    const running = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const { open } = twoHolds(() => {
      running.resolve();
      return gate.promise;
    });
    const harness = open(durable());
    await park(harness);
    await harness.execute(allow('a'), THREAD);
    const second = harness.execute(
      [
        allow('b'),
        userText('also do X'),
      ],
      THREAD,
    );
    await within(running.promise, 'tool a');
    await within(
      harness.execute('stop now', {
        ...THREAD,
        deliveryMode: 'interrupt',
      }),
      'the interrupt',
    );
    gate.resolve();
    await within(second, 'execute()');
    await within(harness.waitForIdle(), 'the thread');
  });

  it('sent again while the turn still holds another call, lets the answer to that one in', async () => {
    const { server, runs, open } = twoHolds();
    const storage = durable();
    const first = open(storage);
    await park(first);
    await first.close();

    const second = open(storage, 6e4);
    await second.execute(allow('a'), THREAD);
    await within(
      second.execute(
        [
          allow('a'),
          userText('x'),
        ],
        THREAD,
      ),
      'the retry',
    );
    await within(
      second.execute(
        [
          allow('b'),
          userText('y'),
        ],
        THREAD,
      ),
      'the answer to b',
    );
    await within(second.waitForIdle(), 'the thread');
    expect(runs).toEqual([
      'a',
      'b',
    ]);
    expect(sentTexts(server)).toEqual([
      'start',
      'x',
      'y',
    ]);
    await second.close();
  });

  it('keeps the place of its text among the messages around it', async () => {
    const { server, open } = twoHolds();
    const harness = open(durable());
    await park(harness);
    const sent = [
      harness.execute('before', THREAD),
      harness.execute(allow('a'), THREAD),
      harness.execute(
        [
          allow('b'),
          userText('with b'),
        ],
        THREAD,
      ),
      harness.execute('after', THREAD),
    ];
    await within(Promise.all(sent), 'execute()');
    await harness.execute('last', THREAD);
    await within(harness.waitForIdle(), 'the thread');
    expect(sentTexts(server)).toEqual([
      'start',
      'before',
      'with b',
      'after',
      'last',
    ]);
  });

  it('wakes the turn for the decisions taken before one that is refused', async () => {
    const { runs, open } = twoHolds();
    const harness = open(durable());
    await park(harness);
    const error = await harness
      .execute(
        [
          allow('a'),
          {
            ...allow('b'),
            callId: 'call_unknown',
          },
        ],
        THREAD,
      )
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(Error);
    await within(harness.waitForIdle(), 'the thread');
    expect(runs).toEqual([
      'a',
    ]);
  });
});

describe('a message kept behind a parked turn', () => {
  it('stays ahead of one sent as the turn is resumed', async () => {
    const { server, open } = twoHolds();
    const harness = open(durable());
    await park(harness);
    await harness.execute('kept', THREAD);
    await harness.execute(
      [
        allow('a'),
        allow('b'),
      ],
      THREAD,
    );
    await harness.execute('later', THREAD);
    await within(harness.waitForIdle(), 'the thread');
    expect(sentTexts(server)).toEqual([
      'start',
      'kept',
      'later',
    ]);
  });
});

describe('a steer kept for a parked turn', () => {
  it('does not hold up the next message when the turn is already being resumed', async () => {
    const { open } = twoHolds();
    const storage = durable();
    const first = open(storage);
    await park(first);
    await first.close();

    const gate = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<void>();
    let isHeld = true;
    const harness = open(
      {
        ...storage,
        get: async (key) => {
          if (isHeld) {
            isHeld = false;
            reading.resolve();
            await gate.promise;
          }
          return storage.get(key);
        },
      },
      6e4,
      {
        steerWhileHeld: 'defer',
      },
    );
    const steer = harness.execute('steer', {
      ...THREAD,
      deliveryMode: 'between-rounds',
    });
    await reading.promise;
    // The steer has seen the turn at rest; now something else resumes it.
    await harness.wake(THREAD);
    gate.resolve();
    await within(harness.execute('next', THREAD), 'the next message');
    await harness.execute(
      [
        allow('a'),
        allow('b'),
      ],
      THREAD,
    );
    await within(steer, 'the steer');
    await within(harness.waitForIdle(), 'the thread');
    await harness.close();
  });
});
