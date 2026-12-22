import { expect, test } from 'bun:test';
import type { ContextData } from '@noetic-tools/types';
import {
  AgentHarness,
  createInMemoryStorage,
  inParallel,
  NoeticErrorImpl,
  runCode,
} from '../../src';

/** A race its first path wins while recording and loses on replay, so the cancelled ones must run. */
function raceOf(concurrency: number, replay: boolean) {
  const started: string[] = [];
  let running = 0;
  let mostRunning = 0;
  const rival = (id: string, wins: boolean) =>
    runCode<ContextData, string, string>({
      id,
      execute: async () => {
        started.push(id);
        running += 1;
        mostRunning = Math.max(mostRunning, running);
        await Bun.sleep(replay ? 5 : 50);
        running -= 1;
        if (!wins) {
          throw new Error(`${id} failed`);
        }
        return id;
      },
    });
  const step = inParallel<ContextData, string, string>({
    id: 'race',
    mode: 'race',
    concurrency,
    paths: [
      runCode<ContextData, string, string>({
        id: 'a',
        execute: async () => {
          await Bun.sleep(1);
          if (replay) {
            throw new Error('a failed');
          }
          return 'a';
        },
      }),
      rival('b', false),
      rival('c', false),
      rival('d', true),
    ],
  });
  return {
    step,
    started,
    mostRunning: () => mostRunning,
  };
}

test.each([
  1,
  2,
  3,
  4,
])('a replayed race that needs its cancelled paths runs up to %i of them at once', async (concurrency) => {
  const storage = createInMemoryStorage();
  const run = async (replay: boolean) => {
    const harness = new AgentHarness({
      name: 'race',
      params: {},
      environment: {
        storage: {
          adapter: storage,
        },
      },
      cassette: true,
    });
    const race = raceOf(concurrency, replay);
    const output = await harness.run(
      race.step,
      '',
      harness.createContext({
        threadId: 't',
      }),
    );
    await harness.close();
    return {
      output,
      started: race.started,
      mostRunning: race.mostRunning(),
    };
  };
  expect((await run(false)).output).toBe('a');
  expect(await run(true)).toEqual({
    output: 'd',
    started: [
      'b',
      'c',
      'd',
    ],
    mostRunning: Math.min(concurrency, 3),
  });
});

test.each([
  [
    2,
    3,
  ],
  [
    2,
    4,
  ],
  [
    3,
    4,
  ],
  [
    3,
    6,
  ],
])('a replayed race whose every path was cancelled keeps to %i of its %i at once', async (concurrency, count) => {
  const storage = createInMemoryStorage();
  const run = async (replay: boolean) => {
    const harness = new AgentHarness({
      name: 'race',
      params: {},
      environment: {
        storage: {
          adapter: storage,
        },
      },
      cassette: true,
    });
    let running = 0;
    let mostRunning = 0;
    const race = inParallel<ContextData, string, string>({
      id: 'race',
      mode: 'race',
      concurrency,
      paths: Array.from(
        {
          length: count,
        },
        (_, index) =>
          runCode<ContextData, string, string>({
            id: `path-${index}`,
            execute: async () => {
              running += 1;
              mostRunning = Math.max(mostRunning, running);
              await Bun.sleep(5);
              running -= 1;
              if (!replay) {
                throw new NoeticErrorImpl({
                  kind: 'cancelled',
                  reason: 'stopped',
                });
              }
              return 'won';
            },
          }),
      ),
    });
    const output = await harness.run(
      runCode<ContextData, string, string>({
        id: 'outer',
        execute: async (input, ctx) => {
          try {
            return await ctx.harness.run(race, input, ctx);
          } catch {
            return 'lost';
          }
        },
      }),
      '',
      harness.createContext({
        threadId: 't',
      }),
    );
    await harness.close();
    return {
      output,
      mostRunning,
    };
  };
  expect((await run(false)).output).toBe('lost');
  expect(await run(true)).toEqual({
    output: 'won',
    mostRunning: concurrency,
  });
});
