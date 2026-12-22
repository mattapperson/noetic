// An `inParallel` graph that stays open for a person, on the Worker storages: a decision
// reaches a parked turn, and is not lost when the object is killed before it is acted on.
// See specs/03-control-flow § Open Graphs and specs/25-platform-packages.

import { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { ContextData, DecisionItem, StorageAdapter } from '@noetic-tools/core';
import { AgentHarness, inParallel, runCode } from '@noetic-tools/core';
import { alarmWake } from '../src/alarm-wake';
import { createD1Storage } from '../src/d1-storage';
import { createDurableObjectStorage } from '../src/durable-object-storage';
import type { Clock, FakeAlarm } from './_helpers';
import { fakeAlarm, fakeD1, fakeObjectSql, HOUR } from './_helpers';

//#region Fixtures

const THREAD = {
  threadId: 't',
};

const DONE: DecisionItem = {
  type: 'noetic:decision',
  callId: 'a',
  output: 'by hand',
};

const storages: Record<string, () => () => StorageAdapter> = {
  D1: () => {
    const db = new Database(':memory:');
    return () =>
      createD1Storage({
        database: fakeD1(db),
      });
  },
  'Durable Object SQL': () => {
    const db = new Database(':memory:');
    return () =>
      createDurableObjectStorage({
        sql: fakeObjectSql(db),
      });
  },
};

const never = <T>(): Promise<T> => new Promise<T>(() => {});

/** Counts writes, and dies at one of them: from then on nothing it does lands or comes back. */
interface Life {
  writes: number;
  readonly dieAt: number;
}

function isAlive(life: Life): boolean {
  return life.writes < life.dieAt;
}

function mortal(storage: StorageAdapter, life: Life): StorageAdapter {
  const write = <T>(run: () => Promise<T>): Promise<T> => {
    life.writes += 1;
    return isAlive(life) ? run() : never<T>();
  };
  const read = <T>(run: () => Promise<T>): Promise<T> => (isAlive(life) ? run() : never<T>());
  const { swap, swapGuarded } = storage;
  assert(swap);
  return {
    get: (key) => read(() => storage.get(key)),
    list: (prefix) => read(() => storage.list(prefix)),
    set: (key, value) => write(() => storage.set(key, value)),
    delete: (key) => write(() => storage.delete(key)),
    swap: (key, prev, next) => write(() => swap.call(storage, key, prev, next)),
    ...(swapGuarded && {
      swapGuarded: (request) => write(() => swapGuarded.call(storage, request)),
    }),
  };
}

interface World {
  readonly storage: () => StorageAdapter;
  readonly alarm: FakeAlarm;
  readonly clock: Clock;
  readonly log: string[];
}

/** An object coming up over the same storage and alarm. */
function comeUp(world: World, dieAt = Number.POSITIVE_INFINITY) {
  const { log, alarm, clock } = world;
  const life: Life = {
    writes: 0,
    dieAt,
  };
  const harness = new AgentHarness({
    name: 'worker',
    params: {},
    now: () => clock.t,
    agentGraph: inParallel<ContextData, string, string>({
      id: 'tasks',
      mode: 'settle',
      onFailure: 'hold',
      paths: [
        runCode<ContextData, string, string>({
          id: 'a',
          execute: async () => {
            if (isAlive(life)) {
              log.push('a');
            }
            throw new Error('a broke');
          },
        }),
        {
          dependsOn: [
            'a',
          ],
          step: runCode<
            ContextData,
            {
              outputs: Record<string, string>;
            },
            string
          >({
            id: 'b',
            execute: async ({ outputs }) => {
              if (isAlive(life)) {
                log.push('b');
              }
              return `b(${outputs.a})`;
            },
          }),
        },
      ],
      merge: (results) => results.map((r) => r.value ?? r.status).join(' '),
    }),
    environment: {
      storage: {
        adapter: mortal(world.storage(), life),
        lease: {
          waitMs: 0,
          ttlMs: 6e4,
        },
        park: {
          graceMs: 1,
          autoWake: false,
        },
      },
    },
  });
  const wake = alarmWake({
    harness,
    alarms: {
      setAlarm: (at) => (isAlive(life) ? alarm.setAlarm(at) : undefined),
      deleteAlarm: () => (isAlive(life) ? alarm.deleteAlarm() : undefined),
    },
    now: () => clock.t,
  });
  return {
    harness,
    wake,
    life,
  };
}

function world(storage: () => StorageAdapter): World {
  return {
    storage,
    alarm: fakeAlarm(),
    clock: {
      t: 1e6,
    },
    log: [],
  };
}

async function parkedWorld(storage: () => StorageAdapter): Promise<World> {
  const w = world(storage);
  const first = comeUp(w);
  await first.harness.execute('go', THREAD);
  expect((await first.harness.getAgentResponse(THREAD)).parked).toEqual({});
  // Nothing but a person ends this wait, so nothing is scheduled.
  expect(w.alarm.at).toBeUndefined();
  await first.harness.close();
  w.clock.t += HOUR;
  return w;
}

const isOver = async (w: World): Promise<boolean> =>
  (await comeUp(w).harness.getStoredThread('t'))?.turn === undefined;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

//#endregion

for (const [name, make] of Object.entries(storages)) {
  describe(`an open graph on ${name}`, () => {
    it('is parked with no alarm, and a decision to a new object starts the dependent', async () => {
      const w = await parkedWorld(make());
      const { harness } = comeUp(w);
      await harness.execute(DONE, THREAD);
      expect((await harness.getAgentResponse(THREAD)).text).toBe('by hand b(by hand)');
      expect(w.log).toEqual([
        'a',
        'b',
      ]);
      expect(w.alarm.at).toBeUndefined();
      await harness.close();
    });

    it('a decision taken by an object that is killed at any write after it is acted on', async () => {
      let isKilled = true;
      for (let dieAt = 1; isKilled; dieAt += 1) {
        const w = await parkedWorld(make());
        const doomed = comeUp(w, dieAt);
        let isTaken = false;
        void doomed.harness.execute(DONE, THREAD).then(
          () => {
            isTaken = true;
          },
          () => {},
        );
        for (let i = 0; i < 100 && isAlive(doomed.life) && !(await isOver(w)); i += 1) {
          await pause(1);
        }
        isKilled = !isAlive(doomed.life);
        doomed.wake.stop();
        // Taken: the alarm it left brings the next object. Not taken: the sender sends it again.
        for (let i = 0; i < 5 && !(await isOver(w)); i += 1) {
          const next = comeUp(w);
          if (!isTaken) {
            await next.harness.execute(DONE, THREAD).catch(() => {});
            isTaken = true;
          }
          w.clock.t = Math.max(w.clock.t, w.alarm.at ?? w.clock.t);
          await next.wake.alarm();
          await next.harness.close();
        }
        expect([
          dieAt,
          await isOver(w),
        ]).toEqual([
          dieAt,
          true,
        ]);
        expect(w.log.filter((id) => id === 'a')).toHaveLength(1);
        expect(w.log).toContain('b');
      }
    }, 6e4);
  });
}
