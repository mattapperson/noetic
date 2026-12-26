/**
 * What two harnesses do with one thread's turns and messages: an abort that finds its parked turn
 * resumed by the other one, and whoever waits here for what the other one ends (spec 23a).
 */

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import { frameworkCast } from '@noetic-tools/types';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { approve, CountedThread, hear, send, statusOf, until } from './_counted';
import type { Storage } from './_worker';
import { gated, leaseElsewhere, THREAD } from './_worker';

const LEASED = [
  'swap',
  'guarded',
] as const satisfies ReadonlyArray<Storage>;

const RECORD_KEY = `session:${THREAD.threadId}`;

async function note(host: AgentHarness, events: string[]): Promise<void> {
  for await (const { type, data } of host.getFullStream(THREAD)) {
    const name = type.split(':')[1] ?? '';
    if (name.startsWith('turn_')) {
      events.push(`${name} ${data.messageIds ?? data.errorKind ?? ''} ${data.text ?? ''}`.trim());
    }
  }
}

/** The turn events that `host` emits: the messages of each, or the answer that is replayed. */
function follow(host: AgentHarness): string[] {
  const events: string[] = [];
  void note(host, events);
  return events;
}

async function isParked(thread: CountedThread): Promise<boolean> {
  const row = await thread.storage.get<{
    turn?: {
      parked?: unknown;
    };
  }>(RECORD_KEY);
  return row?.turn?.parked !== undefined;
}

describe('an abort whose parked turn another harness resumes', () => {
  it.each(LEASED)('stops the turn there before it resolves, on %s', async (kind) => {
    const thread = new CountedThread(kind);
    const goOn = Promise.withResolvers<void>();
    let isWatched = false;
    let hasResumed = false;
    const other = thread.open(
      gated(thread.storage, async () => {
        if (isWatched && !hasResumed && !(await isParked(thread))) {
          hasResumed = true;
        }
        if (hasResumed) {
          await goOn.promise;
        }
      }),
    );
    // The mark of the abort is not stored, and the turn is resumed between the read that finds it
    // parked and the write that drops it.
    let isArmed = false;
    let failsNext = false;
    let resumed: Promise<void> | undefined;
    const here = thread.open(
      gated(thread.storage, async (key, next) => {
        if (!isArmed || key !== RECORD_KEY) {
          return;
        }
        if (next !== undefined && failsNext) {
          failsNext = false;
          throw new Error('disk');
        }
        if (next === undefined && !failsNext) {
          reads += 1;
          if (reads === 2) {
            isArmed = false;
            isWatched = true;
            resumed = approve(other);
            await until(() => hasResumed, 1e3);
          }
        }
      }),
    );
    let reads = 0;
    await send(here, 'hold x');
    expect(await hear(here)).toBe('parked');
    isArmed = true;
    failsNext = true;
    await here.abort(THREAD);
    expect(thread.countOf('hold x')).toBe(0);
    goOn.resolve();
    await resumed;
    await other.waitForIdle();
    expect(thread.countOf('hold x')).toBe(0);
    if (kind === 'swap') {
      expect(hasResumed).toBe(true);
    }
    thread.stop();
  });
});

describe('whoever waits for a message kept behind the parked turn of another harness', () => {
  const keepOne = async (kind: (typeof LEASED)[number], taskPollMs: number) => {
    const thread = new CountedThread(kind);
    const other = thread.open();
    const here = thread.open(thread.storage, {
      park: {
        taskPollMs,
      },
    });
    await send(here, 'one');
    expect(await hear(here)).toBe('re: one');
    await send(other, 'hold x');
    expect(await hear(other)).toBe('parked');
    const events = follow(here);
    await send(here, 'two');
    return {
      thread,
      other,
      here,
      events,
    };
  };

  it.each(LEASED)('is not told the answer of an earlier turn, on %s', async (kind) => {
    const { thread, here } = await keepOne(kind, 1e9);
    expect(await hear(here)).toBe('nothing');
    await here.close();
    expect(await hear(here)).toContain('closed');
    thread.stop();
  });

  it.each(LEASED)('is told its answer once the other one ran it, on %s', async (kind) => {
    const { thread, other, here } = await keepOne(kind, 5);
    const answer = here.getAgentResponse(THREAD);
    await thread.finish([
      other,
    ]);
    expect((await answer).text).toBe('re: two');
    expect(thread.countOf('two')).toBe(1);
    thread.stop();
  });
});

describe('whoever waits for a turn that parked here', () => {
  const parkOne = async (kind: (typeof LEASED)[number], taskPollMs: number) => {
    const thread = new CountedThread(kind);
    const here = thread.open(thread.storage, {
      park: {
        taskPollMs,
      },
    });
    const events = follow(here);
    await send(here, 'hold x');
    expect(await hear(here)).toBe('parked');
    return {
      thread,
      here,
      events,
      other: thread.open(),
    };
  };
  const GIVEN_UP = [
    'turn_started hold x',
    'turn_parked',
    'turn_started hold x',
    'turn_aborted cancelled',
  ];

  it.each(LEASED)('is told that another harness aborted it, on %s', async (kind) => {
    const { thread, here, other, events } = await parkOne(kind, 5);
    await other.abort(THREAD);
    await until(() => events.length > 2, 1e3);
    expect(events).toEqual(GIVEN_UP);
    expect(await hear(here)).toContain('Cancelled');
    thread.stop();
  });

  it.each(LEASED)('is told the answer that another harness ended it with, on %s', async (kind) => {
    const { thread, here, other, events } = await parkOne(kind, 5);
    await approve(other);
    await until(() => events.length > 2, 1e3);
    expect(events).toEqual([
      'turn_started hold x',
      'turn_parked',
      'turn_replayed hold x re: hold x',
    ]);
    expect(await hear(here)).toBe('re: hold x');
    thread.stop();
  });

  it.each(LEASED)('is told at the next wake without a timer, on %s', async (kind) => {
    const { thread, here, other, events } = await parkOne(kind, 1e9);
    await other.abort(THREAD);
    await Bun.sleep(20);
    expect(events).toHaveLength(2);
    await here.wake();
    await until(() => events.length > 2);
    expect(events).toEqual(GIVEN_UP);
    thread.stop();
  });

  it.each(LEASED)('is told the answer though an interrupt comes here next, on %s', async (kind) => {
    const { thread, here, other, events } = await parkOne(kind, 1e9);
    await approve(other);
    await other.waitForIdle();
    await send(here, 'now', {
      deliveryMode: 'interrupt',
    });
    expect(await hear(here)).toBe('re: now');
    await until(() => events.length > 4);
    expect(events).toEqual([
      'turn_started hold x',
      'turn_parked',
      'turn_replayed hold x re: hold x',
      'turn_started now',
      'turn_completed',
    ]);
    thread.stop();
  });

  it.each(LEASED)('is told before the next message is answered here, on %s', async (kind) => {
    const { thread, here, other, events } = await parkOne(kind, 1e9);
    await other.abort(THREAD);
    await send(here, 'two');
    expect(await hear(here)).toBe('re: two');
    await until(() => events.length > 5);
    expect(events).toEqual([
      ...GIVEN_UP,
      'turn_started two',
      'turn_completed',
    ]);
    thread.stop();
  });

  it.each(LEASED)('is told of an abort here as it resolves, on %s', async (kind) => {
    const { thread, here, events } = await parkOne(kind, 1e9);
    await here.abort(THREAD);
    await Bun.sleep(1);
    expect(events).toEqual(GIVEN_UP);
    thread.stop();
  });

  it.each(LEASED)('is told of an abort where it never ran, on %s', async (kind) => {
    const { thread, other } = await parkOne(kind, 1e9);
    await other.abort(THREAD);
    expect(await hear(other)).toContain('Cancelled');
    thread.stop();
  });

  it.each(
    LEASED,
  )('hears once that it can be sent again when another harness has done so, on %s', async (kind) => {
    const thread = new CountedThread(kind);
    const goOn = Promise.withResolvers<void>();
    // The other harness has the message, and begins its turn only once the abort here is over.
    const other = thread.open(
      gated(thread.storage, async (key, next) => {
        if (next !== undefined && key.startsWith('turn-lease:')) {
          await goOn.promise;
        }
      }),
    );
    // It is sent there between the write that gives the turn up here and the one that drops it.
    let isAborting = false;
    let sentAgain: Promise<void> | undefined;
    const here = thread.open(
      gated(thread.storage, async (key, next) => {
        if (!isAborting || sentAgain || key !== RECORD_KEY || next === undefined) {
          return;
        }
        const row = await thread.storage.get<{
          turn?: {
            sentAgain?: unknown;
          };
        }>(RECORD_KEY);
        if (row?.turn?.sentAgain) {
          sentAgain = send(other, 'hold x');
          await sentAgain;
        }
      }),
      {
        park: {
          taskPollMs: 1e9,
        },
      },
    );
    const events = follow(here);
    await send(here, 'hold x');
    expect(await hear(here)).toBe('parked');
    isAborting = true;
    await here.abort(THREAD);
    assert(sentAgain);
    expect(await statusOf(here, 'hold x')).toBe('retry');
    expect(await hear(here)).toContain('can be sent again');
    const told = [
      'turn_started hold x',
      'turn_parked',
      'turn_started hold x',
      'turn_aborted',
    ];
    await until(() => events.length >= told.length);
    expect(events).toEqual(told);

    goOn.resolve();
    await until(async () => (await other.pending(THREAD)).length > 0, 1e3);
    await approve(other);
    await other.waitForIdle();
    expect(await hear(other)).toBe('re: hold x');
    expect(thread.countOf('hold x')).toBe(1);
    await here.wake();
    await Bun.sleep(5);
    expect(events).toEqual(told);
    expect(thread.countOf('hold x')).toBe(1);
    thread.stop();
  });

  it.each(LEASED)('is told once of a steer that it took, on %s', async (kind) => {
    const thread = new CountedThread(kind);
    const here = thread.open(thread.storage, {
      park: {
        taskPollMs: 1e9,
      },
    });
    const events = follow(here);
    thread.hold('one');
    await send(here, 'one');
    await until(() => thread.countOf('one') > 0, 1e3);
    await send(here, 'hold s', {
      deliveryMode: 'between-rounds',
    });
    thread.letGo();
    expect(await hear(here)).toBe('parked');
    await approve(here);
    await here.waitForIdle();
    await here.wake();
    await Bun.sleep(5);
    expect(events).toEqual([
      'turn_started one',
      'turn_parked',
      'turn_started one',
      'turn_completed',
    ]);
    thread.stop();
  });

  it.each(LEASED)('is told that it failed once another one took it off, on %s', async (kind) => {
    const { thread, here, events } = await parkOne(kind, 1e9);
    await send(here, 'two');
    const row = await thread.storage.get<{
      turn: {
        parked?: unknown;
      };
    }>(RECORD_KEY);
    assert(row);
    const { parked: _parked, ...turn } = row.turn;
    await thread.storage.set(RECORD_KEY, {
      ...row,
      turn: {
        ...turn,
        stopped: {
          at: 1,
          reason: 'the model is down',
        },
      },
    });
    const next = thread.open();
    await next.wake();
    await next.waitForIdle();
    expect(await statusOf(here, 'hold x')).toBe('retry');
    await here.wake();
    await until(() => events.length > 4);
    expect(events).toEqual([
      'turn_started hold x',
      'turn_parked',
      'turn_started hold x',
      'turn_aborted',
      'turn_replayed two re: two',
    ]);
    thread.stop();
  });
});

describe('whoever waits for the first of two messages kept here', () => {
  it.each(LEASED)('is told its answer though the second still waits, on %s', async (kind) => {
    const thread = new CountedThread(kind);
    const other = thread.open();
    const here = thread.open(thread.storage, {
      park: {
        taskPollMs: 1e9,
      },
    });
    const events = follow(here);
    await send(other, 'hold x');
    expect(await hear(other)).toBe('parked');
    await send(here, 'two');
    await other.abort(THREAD);
    await other.waitForIdle();
    await until(async () => (await statusOf(other, 'two')) === 'answered', 1e3);
    await send(other, 'hold y');
    expect(await hear(other)).toBe('parked');
    await send(here, 'three');
    await here.wake();
    await until(() => events.length > 0);
    expect(events).toEqual([
      'turn_replayed two re: two',
    ]);
    expect(await hear(here)).toBe('nothing');
    thread.stop();
  });
});

describe('whoever waits for a message kept here that another harness ran and failed at', () => {
  const FAILED = {
    'off the record': {
      unanswered: [
        {
          id: 'two',
          status: 'retry',
        },
      ],
    },
    'still on record': {
      turn: {
        executionId: 'theirs',
        messageIds: [
          'two',
        ],
        startedAt: 0,
        stopped: {
          at: 1,
          reason: 'the model is down',
        },
      },
    },
  };

  it.each(
    LEASED.flatMap((kind) =>
      (
        [
          'off the record',
          'still on record',
        ] as const
      ).map(
        (how) =>
          [
            kind,
            how,
          ] as const,
      ),
    ),
  )('is told that, and not that it was dropped, on %s with the turn %s', async (kind, how) => {
    const thread = new CountedThread(kind);
    const other = thread.open();
    const here = thread.open(thread.storage, {
      park: {
        taskPollMs: 1e9,
      },
    });
    await send(other, 'hold x');
    expect(await hear(other)).toBe('parked');
    await send(here, 'two');
    expect(await hear(here)).toBe('nothing');
    const {
      turn: _turn,
      steers: _steers,
      ...row
    } = (await thread.storage.get<{
      turn: unknown;
      steers: unknown;
    }>(RECORD_KEY)) ?? {
      turn: undefined,
      steers: undefined,
    };
    await thread.storage.set(RECORD_KEY, {
      ...row,
      ...FAILED[how],
    });
    const answer = hear(here);
    await here.wake();
    expect(await answer).toContain('its turn failed');
    thread.stop();
  });
});

describe('messages that share a delivery, some of which another harness has answered', () => {
  const done = (id: string) => ({
    messageIds: [
      id,
    ],
    text: `there: ${id}`,
  });
  const CASES = {
    'the first': {
      record: {
        done: [
          done('one'),
        ],
      },
      events: [
        'turn_replayed one there: one',
        'turn_started two',
        'turn_completed',
      ],
      answer: 're: two',
    },
    both: {
      record: {
        done: [
          done('one'),
          done('two'),
        ],
      },
      events: [
        'turn_replayed one there: one',
        'turn_replayed two there: two',
      ],
      answer: 'there: two',
    },
    'the first, and dropped the last': {
      record: {
        done: [
          done('one'),
        ],
        unanswered: [
          {
            id: 'two',
            status: 'dropped',
          },
        ],
      },
      events: [
        'turn_started two',
        'turn_aborted cancelled',
        'turn_replayed one there: one',
      ],
      answer: 'there: one',
    },
  };

  it.each(
    LEASED.flatMap((kind) =>
      (
        [
          'the first',
          'both',
          'the first, and dropped the last',
        ] as const
      ).map(
        (which) =>
          [
            kind,
            which,
          ] as const,
      ),
    ),
  )('are each told, on %s with %s', async (kind, which) => {
    const thread = new CountedThread(kind);
    await leaseElsewhere(thread.storage);
    const here = thread.open();
    const events = follow(here);
    await send(here, 'one');
    await Bun.sleep(5);
    await send(here, 'two', {
      deliveryMode: 'interrupt',
    });
    await Bun.sleep(5);
    const { record, events: told, answer } = CASES[which];
    await thread.storage.set(RECORD_KEY, {
      items: [],
      ...record,
    });
    const heard = here.getAgentResponse(THREAD);
    await leaseElsewhere(thread.storage, 0);
    expect((await heard).text).toBe(answer);
    await until(() => events.length >= told.length);
    expect(events).toEqual(told);
    thread.stop();
  });
});

describe('two harnesses that take up one message at once, on storage without swap', () => {
  const THEIRS = {
    executionId: 'theirs',
    messageIds: [
      'one',
    ],
    inputItems: [
      {
        id: 'theirs',
        type: 'message',
        role: 'user',
        status: 'completed',
        content: [
          {
            type: 'input_text',
            text: 'one',
          },
        ],
      },
    ],
    takenSteers: [
      's',
    ],
    stopped: {
      at: 1,
      reason: 'the model is down',
    },
  };

  /** The first turn that a harness stores for `one` when that of another lands as it reads for the `at`th time. */
  const beginBehind = async (at: number) => {
    const thread = new CountedThread('plain');
    let reads = 0;
    let begun: Partial<typeof THEIRS> | undefined;
    const here = thread.open(
      gated(thread.storage, async (key, next) => {
        if (key !== RECORD_KEY || begun) {
          return;
        }
        if (next !== undefined) {
          begun = frameworkCast<{
            turn?: Partial<typeof THEIRS>;
          }>(next).turn;
          return;
        }
        reads += 1;
        if (reads === at) {
          await thread.storage.set(RECORD_KEY, {
            items: [],
            turn: THEIRS,
          });
        }
      }),
    );
    await send(here, 'one');
    await here.waitForIdle();
    thread.stop();
    return {
      begun,
      hasLanded: reads >= at,
    };
  };

  it('keep what the turn had, though the later one looked before it was there', async () => {
    const executions = new Set<boolean>();
    for (let at = 1; ; at += 1) {
      const { begun, hasLanded } = await beginBehind(at);
      if (!hasLanded) {
        break;
      }
      expect(begun?.takenSteers).toEqual([
        's',
      ]);
      executions.add(begun?.executionId === 'theirs');
    }
    // It goes on with the turn that it saw, and begins its own over one that it did not see.
    expect(executions).toEqual(
      new Set([
        true,
        false,
      ]),
    );
  });
});
