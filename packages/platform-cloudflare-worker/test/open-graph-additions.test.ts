// Paths added to an open graph on the Worker storages: an object killed at any write of an
// addition, a close or a drop leaves all of it or none, and the next object goes on.
// See specs/03-control-flow § Adding Paths and specs/25-platform-packages.

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { PathsItem, StorageAdapter, WorkflowNode } from '@noetic-tools/core';
import { AgentHarness, isNoeticError, tool, workflow } from '@noetic-tools/core';
import { z } from 'zod';
import { alarmWake } from '../src/alarm-wake';
import type { Clock, FakeAlarm } from './_helpers';
import { fakeAlarm, HOUR } from './_helpers';
import type { Life } from './_mortal-storage';
import { isAlive, mortal, pause, storages } from './_mortal-storage';

//#region Fixtures

const THREAD = {
  threadId: 't',
};

interface World {
  readonly storage: () => StorageAdapter;
  readonly alarm: FakeAlarm;
  readonly clock: Clock;
  readonly log: string[];
}

const begin = (id: string, dependsOn?: string[]): WorkflowNode => ({
  kind: 'invokeTool',
  id,
  toolName: 'begin',
  args: {
    name: id,
  },
  ...(dependsOn && {
    dependsOn,
  }),
});

const adding = (key: string, ...add: WorkflowNode[]): PathsItem => ({
  type: 'noetic:paths',
  parallel: 'tasks',
  key,
  add,
});

const CLOSE: PathsItem = {
  type: 'noetic:paths',
  parallel: 'tasks',
  close: true,
};

const DROP: PathsItem = {
  type: 'noetic:paths',
  parallel: 'tasks',
  drop: [
    'a',
    'b',
  ],
};

/** An object coming up over the same storage and alarm. */
function comeUp({ storage, log, alarm, clock }: World, dieAt = Number.POSITIVE_INFINITY) {
  const life: Life = {
    writes: 0,
    dieAt,
  };
  const harness = new AgentHarness({
    name: 'worker',
    params: {},
    now: () => clock.t,
    agentGraph: workflow({
      id: 'flow',
      document: {
        version: 1,
        root: {
          kind: 'inParallel',
          id: 'tasks',
          mode: 'settle',
          onFailure: 'hold',
          open: true,
          merge: 'results',
          paths: [],
        },
      },
      tools: [
        tool({
          name: 'begin',
          description: 'Starts work.',
          input: z.object({
            name: z.string(),
          }),
          output: z.string(),
          execute: async ({ name }) => {
            if (isAlive(life)) {
              log.push(name);
            }
            return `began ${name}`;
          },
        }),
      ],
    }),
    environment: {
      storage: {
        adapter: mortal(storage(), life),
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

/** A thread whose graph has no paths yet, at rest. */
async function idle(storage: () => StorageAdapter): Promise<World> {
  const world: World = {
    storage,
    alarm: fakeAlarm(),
    clock: {
      t: 1e6,
    },
    log: [],
  };
  const { harness } = comeUp(world);
  await harness.execute('go', THREAD);
  expect((await harness.getAgentResponse(THREAD)).parked).toEqual({});
  // Only an addition or the close ends this wait, so nothing is scheduled.
  expect(world.alarm.at).toBeUndefined();
  await harness.close();
  world.clock.t += HOUR;
  return world;
}

/** The statuses of the paths, or `over` once the turn has ended. */
async function stateOf(world: World): Promise<string> {
  const { harness } = comeUp(world);
  const stored = await harness.getStoredThread('t');
  return stored?.turn
    ? (stored.paths ?? []).map(({ id, status }) => `${id}:${status}`).join(' ')
    : 'over';
}

async function until(world: World, expected: string, rounds: number): Promise<void> {
  for (let i = 0; i < rounds && (await stateOf(world)) !== expected; i += 1) {
    await pause(1);
  }
}

/** Sends `item` once an object that died with it is gone, unless it was told the item landed. */
async function goOn(world: World, item: PathsItem, isTaken: boolean): Promise<void> {
  const { harness, wake } = comeUp(world);
  if (!isTaken) {
    await harness.execute(item, THREAD).catch((error: unknown) => {
      // The graph may have ended on the item already.
      assert(isNoeticError(error) && error.noeticError.kind === 'paths_refused');
      expect(error.noeticError.code).toBe('not_open');
    });
  }
  world.clock.t = Math.max(world.clock.t, world.alarm.at ?? world.clock.t);
  await wake.alarm();
  await pause(5);
  await harness.close();
}

/** Kills an object at each write it makes for `item`, and expects the next ones to reach `expected`. */
async function killedAtEveryWrite(
  make: () => () => StorageAdapter,
  {
    item,
    expected,
    before,
  }: {
    item: PathsItem;
    expected: string;
    before: PathsItem[];
  },
): Promise<World[]> {
  const worlds: World[] = [];
  let isKilled = true;
  for (let dieAt = 1; isKilled; dieAt += 1) {
    const world = await idle(make());
    for (const earlier of before) {
      const { harness } = comeUp(world);
      await harness.execute(earlier, THREAD);
      await harness.getAgentResponse(THREAD);
      await harness.close();
      world.clock.t += HOUR;
    }
    const doomed = comeUp(world, dieAt);
    let isTaken = false;
    void doomed.harness.execute(item, THREAD).then(
      () => {
        isTaken = true;
      },
      () => {},
    );
    for (
      let i = 0;
      i < 100 && isAlive(doomed.life) && (await stateOf(world)) !== expected;
      i += 1
    ) {
      await pause(1);
    }
    await pause(5);
    isKilled = !isAlive(doomed.life);
    doomed.wake.stop();
    for (let i = 0; i < 5 && (i === 0 || (await stateOf(world)) !== expected); i += 1) {
      world.clock.t += HOUR;
      await goOn(world, item, isTaken);
      isTaken = true;
    }
    expect([
      dieAt,
      await stateOf(world),
    ]).toEqual([
      dieAt,
      expected,
    ]);
    worlds.push(world);
  }
  expect(worlds.length).toBeGreaterThan(2);
  return worlds;
}

//#endregion

const FIRST = adding(
  'k',
  begin('a'),
  begin('b', [
    'a',
  ]),
);

for (const [name, make] of Object.entries(storages)) {
  describe(`an open graph that takes paths on ${name}`, () => {
    it('is parked with no alarm, takes paths in a new object, and ends when closed', async () => {
      const world = await idle(make());
      const { harness } = comeUp(world);
      expect(await harness.execute(FIRST, THREAD)).toEqual({
        status: 'applied',
      });
      await until(world, 'a:done b:done', 200);
      expect(await stateOf(world)).toBe('a:done b:done');
      await harness.close();
      const next = comeUp(world).harness;
      expect(await next.execute(FIRST, THREAD)).toEqual({
        status: 'duplicate',
      });
      await next.execute(CLOSE, THREAD);
      await until(world, 'over', 200);
      expect(await stateOf(world)).toBe('over');
      expect(world.log).toEqual([
        'a',
        'b',
      ]);
      expect(world.alarm.at).toBeUndefined();
      await next.close();
    });

    it('keeps what several objects add at once', async () => {
      const world = await idle(make());
      const objects = Array.from(
        {
          length: 5,
        },
        () => comeUp(world).harness,
      );
      const receipts = await Promise.all(
        objects.map((harness, i) => harness.execute(adding(`k${i}`, begin(`p${i}`)), THREAD)),
      );
      expect(receipts.map(({ status }) => status)).toEqual(Array(5).fill('applied'));
      for (let i = 0; i < 300 && new Set(world.log).size < 5; i += 1) {
        await pause(5);
      }
      expect(
        [
          ...world.log,
        ].sort(),
      ).toEqual([
        'p0',
        'p1',
        'p2',
        'p3',
        'p4',
      ]);
      await Promise.all(objects.map((harness) => harness.close()));
    });

    it('goes on with an addition whose object is killed at any write', async () => {
      const worlds = await killedAtEveryWrite(make, {
        item: FIRST,
        expected: 'a:done b:done',
        before: [],
      });
      for (const { log } of worlds) {
        // A path whose object died before its result was stored runs again.
        expect(new Set(log)).toEqual(
          new Set([
            'a',
            'b',
          ]),
        );
      }
    }, 6e4);

    it('ends though the object that closes it is killed at any write', async () => {
      const worlds = await killedAtEveryWrite(make, {
        item: CLOSE,
        expected: 'over',
        before: [
          FIRST,
        ],
      });
      for (const { log } of worlds) {
        expect(log).toEqual([
          'a',
          'b',
        ]);
      }
    }, 6e4);

    it('forgets dropped paths though the object that drops them is killed at any write', async () => {
      const worlds = await killedAtEveryWrite(make, {
        item: DROP,
        expected: '',
        before: [
          FIRST,
        ],
      });
      for (const world of worlds) {
        const { harness } = comeUp(world);
        expect(await harness.execute(FIRST, THREAD)).toEqual({
          status: 'duplicate',
        });
        await expect(harness.execute(adding('k2', begin('a')), THREAD)).rejects.toMatchObject({
          noeticError: {
            code: 'id_used',
          },
        });
        expect(world.log).toEqual([
          'a',
          'b',
        ]);
        await harness.close();
      }
    }, 6e4);
  });
}
