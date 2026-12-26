// The watchers that wake parked turns. See specs/23-durable-execution § Parked turns.

import { describe, expect, it, spyOn } from 'bun:test';
import assert from 'node:assert';
import type {
  ConnectionEventInit,
  ContextData,
  EventStream,
  StepWaitOutput,
} from '@noetic-tools/types';
import { z } from 'zod';
import { runCode, step } from '../../src/builders/step-builders';
import { createInMemoryConnection } from '../../src/connections/in-memory-connection';
import { defineSource } from '../../src/connections/sources';
import { AgentHarness } from '../../src/harness/agent-harness';
import type { AgentHarnessOpts } from '../../src/harness/harness-options';
import type { ParkWatcherHost } from '../../src/harness/park-watchers';
import { ParkWatchers } from '../../src/harness/park-watchers';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { sleep } from '../_helpers';
import { eventually } from '../interpreter/_path-fixtures';

const TURN = {
  executionId: 'e',
  until: undefined,
};

/** Replays the one event, `1`, to who listens from before it, then stays open. */
async function* messages(cursor: string | null, signal: AbortSignal) {
  if (cursor !== '1') {
    yield {
      type: 'event' as const,
      event: {
        type: 'reply',
        id: 'reply-1',
        time: '2026-01-01T00:00:00Z',
        cursor: '1',
        payload: {},
      } satisfies ConnectionEventInit,
    };
  }
  while (!signal.aborted) {
    await sleep(1);
  }
}

function host(over: Partial<ParkWatcherHost>): {
  host: ParkWatcherHost;
  cursors: Array<string | null>;
} {
  const cursors: Array<string | null> = [];
  return {
    cursors,
    host: {
      listen: async (_connection, { cursor, signal }) => {
        cursors.push(cursor);
        const stream: EventStream<ConnectionEventInit> = {
          ready: Promise.resolve({
            cursor,
          }),
          close: async () => {},
          [Symbol.asyncIterator]: () => messages(cursor, signal),
        };
        return stream;
      },
      waits: async () => [
        {
          key: 'w',
          connection: 'inbox',
          event: 'reply',
          cursor: '0',
        },
      ],
      tasks: async () => [],
      taskState: async () => undefined,
      wake: async () => true,
      parked: async () => 'e',
      now: () => Date.now(),
      ...over,
    },
  };
}

describe('ParkWatchers', () => {
  it('wakes the turn though a read fails as it does', async () => {
    let reads = 0;
    let wakes = 0;
    const watchers = new ParkWatchers(
      host({
        parked: async () => {
          reads += 1;
          if (reads === 1) {
            throw new Error('storage blip');
          }
          return 'e';
        },
        wake: async () => {
          wakes += 1;
          return true;
        },
      }).host,
      1,
      1,
    );
    watchers.watch('t', TURN);
    await eventually(() => wakes === 1);
    watchers.stopAll();
  });

  it('hears the event again that it could not wake the turn for', async () => {
    let canWake = false;
    let wakes = 0;
    const fake = host({
      wake: async () => {
        wakes += canWake ? 1 : 0;
        return canWake;
      },
    });
    // Every try to wake it fails, for longer than a watcher tries.
    const watchers = new ParkWatchers(fake.host, 1, 1);
    watchers.watch('t', TURN);
    await sleep(2_700);
    expect(fake.cursors).toEqual([
      '0',
      '0',
    ]);
    canWake = true;
    await eventually(() => wakes === 1);
    // Now it has been woken for it, and the turn turns it down.
    const news = watchers.newsOf('e');
    expect(news.expected('w')).toBe('reply-1');
    news.heard('w', {
      id: 'reply-1',
      cursor: '1',
    });
    expect(news.expected('w')).toBeUndefined();
    watchers.watch('t', TURN);
    await eventually(() => fake.cursors.length === 3);
    expect(fake.cursors[2]).toBe('1');
    watchers.stopAll();
  });

  it('watches a paused turn again when it is told to, unless another is watched by then', async () => {
    const woken: string[] = [];
    let parked = 'e';
    const watchers = new ParkWatchers(
      host({
        listen: async () => await new Promise<never>(() => {}),
        parked: async () => parked,
        wake: async () => {
          woken.push(parked);
          return true;
        },
      }).host,
      1,
      1,
    );
    const due = () => ({
      ...TURN,
      until: Date.now() + 20,
    });
    watchers.watch('t', due());
    const watchAgain = watchers.pause('t');
    expect(watchers.has('t')).toBe(false);
    await sleep(40);
    expect(woken).toEqual([]);
    watchAgain();
    await eventually(() => woken.length === 1);
    watchers.watch('t', due());
    const tooLate = watchers.pause('t');
    parked = 'other';
    watchers.watch('t', {
      executionId: 'other',
      until: undefined,
    });
    tooLate();
    await sleep(40);
    expect(woken).toEqual([
      'e',
    ]);
    watchers.stopAll();
  });

  it('leaves no timer behind once it is stopped', async () => {
    const watchers = new ParkWatchers(host({}).host, 1e3, 1);
    watchers.watch('t', TURN, {
      hasRun: true,
    });
    await sleep(10);
    watchers.stopAll();
    const timers = spyOn(globalThis, 'setTimeout');
    try {
      await Promise.resolve();
      for (let i = 0; i < 50; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(timers.mock.calls.filter(([, ms]) => (ms ?? 0) >= 1e3)).toEqual([]);
    } finally {
      timers.mockRestore();
    }
  });

  it('does not wake the turn again for what it was woken for, though the turn never came to it', async () => {
    let wakes = 0;
    const watchers = new ParkWatchers(
      host({
        wake: async () => {
          wakes += 1;
          return true;
        },
        // The step that waits is in a path that waits for a person.
        tasks: async () => [
          {
            connection: 'app',
            taskId: 'task',
          },
        ],
        taskState: async () => 'completed',
      }).host,
      1,
      1,
    );
    for (let i = 0; i < 5; i += 1) {
      watchers.watch('t', TURN, {
        hasRun: true,
      });
      await sleep(15);
    }
    expect(wakes).toBeLessThanOrEqual(2);
    watchers.stopAll();
  });

  it('gets to the end of a backlog the turn never comes to, however slowly it is read', async () => {
    let wakes = 0;
    const last = 40;
    const watchers: ParkWatchers = new ParkWatchers(
      host({
        listen: async (_connection, { cursor }) => ({
          ready: Promise.resolve({
            cursor: cursor ?? '0',
          }),
          close: async () => {},
          async *[Symbol.asyncIterator]() {
            for (let at = Number(cursor ?? 0) + 1; at <= last; at += 1) {
              await sleep(2);
              yield {
                type: 'event',
                event: {
                  type: 'reply',
                  id: `reply-${at}`,
                  cursor: String(at),
                  payload: at,
                  time: '2026-01-01T00:00:00Z',
                },
              };
            }
            await new Promise(() => {});
          },
        }),
        // The step that waits is in a held path, so the turn parks again at once.
        wake: async () => {
          wakes += 1;
          setTimeout(
            () =>
              watchers.watch('t', TURN, {
                hasRun: true,
              }),
            1,
          );
          return true;
        },
      }).host,
      10,
      1,
    );
    watchers.watch('t', TURN);
    await eventually(() => watchers.newsOf('e').expected('w') === `reply-${last}`);
    await sleep(50);
    const settled = wakes;
    await sleep(200);
    expect(wakes).toBe(settled);
    watchers.stopAll();
  });

  it('hears the event again when the turn never ran for it', async () => {
    let wakes = 0;
    const fake = host({
      // Queued, and then the turn could not be resumed.
      wake: async () => {
        wakes += 1;
        return true;
      },
    });
    const watchers = new ParkWatchers(fake.host, 1, 1);
    watchers.watch('t', TURN);
    await eventually(() => wakes === 1);
    // As a routine wake finds it: parked still, and watched by nobody.
    watchers.watch('t', TURN);
    await eventually(() => wakes === 2);
    watchers.stopAll();
  });

  it('takes no word of an operation from a watcher that was stopped', async () => {
    let wakes = 0;
    const late = Promise.withResolvers<string>();
    const reads = [
      late.promise,
    ];
    const watchers = new ParkWatchers(
      host({
        waits: async () => [],
        tasks: async () => [
          {
            connection: 'app',
            taskId: 'task',
          },
        ],
        taskState: () => reads.shift() ?? Promise.resolve('completed'),
        wake: async () => {
          wakes += 1;
          return true;
        },
      }).host,
      1,
      20,
    );
    watchers.watch('t', TURN);
    await sleep(5);
    watchers.stop('t');
    late.resolve('completed');
    await sleep(5);
    watchers.watch('t', TURN);
    await eventually(() => wakes === 1);
    watchers.stopAll();
  });

  it('listens again further and further apart while the stream keeps ending', async () => {
    let starts = 0;
    const watchers = new ParkWatchers(
      host({
        listen: async () => {
          starts += 1;
          return {
            ready: Promise.resolve({
              cursor: '0',
            }),
            close: async () => {},
            async *[Symbol.asyncIterator]() {},
          };
        },
      }).host,
      1,
      1,
    );
    watchers.watch('t', TURN);
    await sleep(2_500);
    // At once and after 1 s; the next is 2 s later.
    expect(starts).toBe(2);
    watchers.stopAll();
  });
});

describe('a turn that a watcher woke', () => {
  const THREAD = {
    threadId: 't',
  };

  function rig(opts: Pick<AgentHarnessOpts, 'agentGraph' | 'connections' | 'now'>): AgentHarness {
    return new AgentHarness({
      name: 'woken',
      params: {},
      ...opts,
      environment: {
        storage: {
          adapter: createInMemoryStorage({
            swap: true,
          }),
          park: {
            graceMs: 20,
            wakeDebounceMs: 5,
            taskPollMs: 10,
          },
        },
      },
    });
  }

  async function finished(harness: AgentHarness): Promise<string> {
    await eventually(async () => !(await harness.getAgentResponse(THREAD)).parked);
    return (await harness.getAgentResponse(THREAD)).text;
  }

  const reply = (accept?: (text: unknown) => boolean) =>
    runCode<ContextData, string, string>({
      id: 'flow',
      execute: async (_input, ctx) => {
        const wait = step.wait({
          id: 'wait',
          connection: 'inbox',
          event: 'reply',
          ...(accept && {
            filter: (event) => accept(event.payload),
          }),
        });
        const { event }: StepWaitOutput = await ctx.harness.run(wait, undefined, ctx);
        return JSON.stringify(event.payload);
      },
    });

  it('does not park before it heard the event, however slowly it comes', async () => {
    const inbox = createInMemoryConnection({
      events: {
        reply: {
          replay: 'durable',
        },
      },
    });
    const { listen } = inbox.connection;
    let isSlow = false;
    Object.assign(inbox.connection, {
      listen: (request: Parameters<typeof listen>[0]): EventStream => {
        const stream = listen.call(inbox.connection, request);
        return {
          ready: stream.ready,
          close: () => stream.close(),
          async *[Symbol.asyncIterator]() {
            for await (const message of stream) {
              // Longer than the grace after which a waiting turn parks.
              await sleep(isSlow ? 80 : 0);
              yield message;
            }
          },
        };
      },
    });
    inbox.connection.emit('reply', 'an earlier one');
    const harness = rig({
      agentGraph: reply(),
      connections: {
        inbox,
      },
    });
    await harness.execute('go', THREAD);
    expect((await harness.getAgentResponse(THREAD)).parked).toEqual({});
    isSlow = true;
    inbox.connection.emit('reply', 'hello');
    expect(await finished(harness)).toBe('"hello"');
    await harness.close();
  });

  /** An app whose one operation runs until `state` changes; `heed` gives up as the wait is aborted. */
  function builder(
    heed: (signal: AbortSignal) => void,
    now?: () => number,
  ): {
    harness: AgentHarness;
    finish: () => void;
  } {
    let state = 'working';
    const app = createInMemoryConnection({
      operations: {
        'app.build': {
          effects: false,
        },
      },
    });
    const { tasks } = app.connection;
    assert(tasks);
    Object.assign(app.connection, {
      call: async () => ({
        status: 'task',
        taskId: 'task',
      }),
      tasks: {
        ...tasks,
        get: async () => ({
          taskId: 'task',
          state,
        }),
        result: async (
          _taskId: string,
          {
            signal,
          }: {
            signal: AbortSignal;
          },
        ) => {
          while (state === 'working' && !signal.aborted) {
            await sleep(1);
          }
          await sleep(80);
          heed(signal);
          return {
            status: 'ok',
            output: 'built',
          };
        },
      },
    });
    const harness = rig({
      agentGraph: [
        step.call<ContextData, string>({
          id: 'build',
          connection: 'app',
          op: 'app.build',
          args: {},
        }),
        runCode<ContextData, unknown, string>({
          id: 'say',
          execute: async (output) => String(output),
        }),
      ],
      connections: {
        app,
      },
      ...(now && {
        now,
      }),
    });
    return {
      harness,
      finish: () => {
        state = 'completed';
      },
    };
  }

  it('does not park before it heard that its operation is over', async () => {
    const { harness, finish } = builder((signal) => signal.throwIfAborted());
    await harness.execute('go', THREAD);
    expect((await harness.getAgentResponse(THREAD)).parked).toEqual({});
    finish();
    expect(await finished(harness)).toBe('built');
    await harness.close();
  });

  it('goes on at once when its result comes just as it parks', async () => {
    // The harness clock, a day behind, is the one wake times are read from.
    const { harness } = builder(
      () => {},
      () => Date.now() - 864e5,
    );
    await harness.execute('go', THREAD);
    expect((await harness.getAgentResponse(THREAD)).parked).toBeDefined();
    expect(await finished(harness)).toBe('built');
    await harness.close();
  });

  it('is not woken again for an event without a cursor that it turned down', async () => {
    const mailbox: string[] = [];
    let looks = 0;
    const harness = rig({
      agentGraph: reply((payload) => {
        looks += 1;
        return payload === 'yes';
      }),
      connections: {
        inbox: defineSource({
          events: {
            reply: z.string(),
          },
          async start({ emit, signal }) {
            let count = 0;
            while (!signal.aborted) {
              const payload = mailbox.shift();
              if (payload !== undefined) {
                count += 1;
                await emit({
                  type: 'reply',
                  id: `reply-${count}`,
                  payload,
                });
              }
              await sleep(1);
            }
          },
        }),
      },
    });
    await harness.execute('go', THREAD);
    expect((await harness.getAgentResponse(THREAD)).parked).toEqual({});
    mailbox.push('no', 'nor this');
    await sleep(400);
    // Once each when the turn is woken for them, whether together or one after the other.
    expect(looks).toBeLessThanOrEqual(3);
    expect(looks).toBeGreaterThanOrEqual(2);
    // It has heard what it was woken for, so it rests again.
    await eventually(async () => !!(await harness.getStoredThread('t'))?.turn?.parked);
    mailbox.push('yes');
    expect(await finished(harness)).toBe('"yes"');
    await harness.close();
  });
});
