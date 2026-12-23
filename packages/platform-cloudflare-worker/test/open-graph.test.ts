// An `inParallel` graph that stays open for a person, on the Worker storages: a decision
// reaches a parked turn, and is not lost when the object is killed before it is acted on.
// See specs/03-control-flow § Open Graphs and specs/25-platform-packages.

import { describe, expect, it } from 'bun:test';
import type { ContextData, DecisionItem, StorageAdapter } from '@noetic-tools/core';
import { AgentHarness, inParallel, runCode } from '@noetic-tools/core';
import { alarmWake } from '../src/alarm-wake';
import type { Clock, FakeAlarm } from './_helpers';
import { fakeAlarm, HOUR } from './_helpers';
import type { Life } from './_mortal-storage';
import { isAlive, mortal, pause, storages } from './_mortal-storage';

//#region Fixtures

const THREAD = {
  threadId: 't',
};

const DONE: DecisionItem = {
  type: 'noetic:decision',
  callId: 'a',
  output: 'by hand',
};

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
