// Open graph compaction on Worker storages:
// 1. Flat-growth benchmark (1,000 tasks = 500 A->B chains on DO SQLite)
// 2. Declarative retention policy flat-growth on DO SQLite
// 3. Crash recovery under `mortal` storage (killed at every write of `compact` on D1 & DO SQLite)
// See specs/03-control-flow § Adding Paths ("Compacting").

import { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type {
  OpenGraphRetention,
  PathsItem,
  StorageAdapter,
  WorkflowNode,
} from '@noetic-tools/core';
import { AgentHarness, tool, workflow } from '@noetic-tools/core';
import { z } from 'zod';
import { alarmWake } from '../src/alarm-wake';
import { createDurableObjectStorage } from '../src/durable-object-storage';
import type { Clock, FakeAlarm } from './_helpers';
import { fakeAlarm, fakeObjectSql, HOUR } from './_helpers';
import type { Life } from './_mortal-storage';
import { isAlive, mortal, pause, storages } from './_mortal-storage';

//#region Fixtures

const THREAD = {
  threadId: 't',
};

const workNode = (id: string, dependsOn?: string[]): WorkflowNode => ({
  kind: 'invokeTool',
  id,
  toolName: 'work',
  args: {
    id,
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

const dropping = (...drop: string[]): PathsItem => ({
  type: 'noetic:paths',
  parallel: 'tasks',
  drop,
});

const compacting = (opts: { beforeRevision?: number; beforeMs?: number } = {}): PathsItem => ({
  type: 'noetic:paths',
  parallel: 'tasks',
  compact: opts,
});

interface StorageMetrics {
  readonly rows: number;
  readonly bytes: number;
}

const SqliteMetricsSchema = z.object({
  rows: z.number(),
  bytes: z.number(),
});

function measureSqlite(db: Database): StorageMetrics {
  return SqliteMetricsSchema.parse(
    db
      .query(
        'SELECT COUNT(*) AS rows, COALESCE(SUM(LENGTH(key) + LENGTH(value)), 0) AS bytes FROM noetic_storage',
      )
      .get(),
  );
}

function createHarness(
  storage: StorageAdapter,
  opts: {
    retention?: OpenGraphRetention;
    now?: () => number;
    log?: string[];
    isAlive?: () => boolean;
  } = {},
): AgentHarness {
  return new AgentHarness({
    name: 'worker',
    params: {},
    now: opts.now,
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
          ...(opts.retention && {
            retention: opts.retention,
          }),
          merge: 'results',
          paths: [],
        },
      },
      tools: [
        tool({
          name: 'work',
          description: 'Runs one task.',
          input: z.object({
            id: z.string(),
          }),
          output: z.string(),
          execute: async ({ id }) => {
            if (!opts.isAlive || opts.isAlive()) {
              opts.log?.push(id);
            }
            return `done:${id}`;
          },
        }),
      ],
    }),
    environment: {
      storage: {
        adapter: storage,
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
}

async function waitForParkedDone(harness: AgentHarness, expectedCount: number): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    const stored = await harness.getStoredThread('t');
    const paths = stored?.paths ?? [];
    if (
      stored?.turn?.parked &&
      paths.length === expectedCount &&
      paths.every((path) => path.status === 'done')
    ) {
      return;
    }
    await pause(1);
  }
  const stored = await harness.getStoredThread('t');
  throw new Error(
    `Timed out waiting for ${expectedCount} done paths (got ${JSON.stringify(stored?.paths)})`,
  );
}

async function waitForParkedEmpty(harness: AgentHarness): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    const stored = await harness.getStoredThread('t');
    if (stored?.turn?.parked && (stored.paths ?? []).length === 0) {
      return;
    }
    await pause(1);
  }
  throw new Error('Timed out waiting for parked empty graph');
}

//#endregion

describe('open graph compaction on Durable Object SQLite', () => {
  it('keeps DO SQLite rows, bytes, and latency flat across 1,000 tasks (500 A->B chains) with periodic compact', async () => {
    const db = new Database(':memory:');
    const storage = createDurableObjectStorage({
      sql: fakeObjectSql(db),
    });
    const harness = createHarness(storage);

    await harness.execute('go', THREAD);
    await waitForParkedEmpty(harness);

    const CHECKPOINTS = new Set([
      50,
      200,
      500,
      800,
      1000,
    ]);
    const results: Array<{
      tasks: number;
      livePaths: number;
      rows: number;
      bytes: number;
      avgPairMs: number;
    }> = [];

    let windowStart = performance.now();
    let windowPairs = 0;

    for (let pair = 1; pair <= 500; pair += 1) {
      const a = `a${pair}`;
      const b = `b${pair}`;
      await harness.execute(
        adding(
          `pair-${pair}`,
          workNode(a),
          workNode(b, [
            a,
          ]),
        ),
        THREAD,
      );
      await waitForParkedDone(harness, 2);
      await harness.execute(dropping(a, b), THREAD);
      windowPairs += 1;

      const tasks = pair * 2;
      if (pair % 25 === 0) {
        // Wake once to drain the last pair's leftovers before compacting through `heard`.
        await harness.wake(THREAD);
        await harness.waitForIdle();
        await waitForParkedEmpty(harness);
        const receipt = await harness.execute(compacting(), THREAD);
        expect(receipt.status).toBe('applied');
        assert(receipt.compacted);
        expect(receipt.compacted.tombstones).toBe(50);
        expect(receipt.compacted.additions).toBe(25);
      }

      if (CHECKPOINTS.has(tasks)) {
        const elapsed = performance.now() - windowStart;
        const stored = await harness.getStoredThread('t');
        const livePaths = (stored?.paths ?? []).length;
        const { rows, bytes } = measureSqlite(db);
        results.push({
          tasks,
          livePaths,
          rows,
          bytes,
          avgPairMs: Number((elapsed / windowPairs).toFixed(2)),
        });
        windowStart = performance.now();
        windowPairs = 0;
      }
    }

    await harness.close();

    // Emit verifiable checkpoint summary table for benchmark inspection.
    console.log(
      [
        '',
        '| Tasks completed | Live paths | DO SQLite rows | DO SQLite bytes | Avg ms / pair |',
        '| ---: | ---: | ---: | ---: | ---: |',
        ...results.map(
          (r) => `| ${r.tasks} | ${r.livePaths} | ${r.rows} | ${r.bytes} B | ${r.avgPairMs} ms |`,
        ),
        '',
      ].join('\n'),
    );

    expect(results).toHaveLength(5);
    for (const checkpoint of results) {
      expect(checkpoint.livePaths).toBe(0);
      expect(checkpoint.rows).toBeLessThan(50);
      expect(checkpoint.bytes).toBeLessThan(25 * 1024);
    }

    // Storage is strictly constant from task 50 through task 1,000.
    const first = results[0];
    const last = results[results.length - 1];
    expect(last.rows).toBe(first.rows);
    expect(Math.abs(last.bytes - first.bytes)).toBeLessThan(512);

    // Latency stays flat (no 4x linear degradation).
    expect(last.avgPairMs).toBeLessThan(first.avgPairMs * 2.5 + 10);
  }, 6e4);

  it('bounds DO SQLite rows automatically with declarative retention.maxTombstones', async () => {
    const db = new Database(':memory:');
    const storage = createDurableObjectStorage({
      sql: fakeObjectSql(db),
    });
    const harness = createHarness(storage, {
      retention: {
        maxTombstones: 10,
      },
    });

    await harness.execute('go', THREAD);
    await waitForParkedEmpty(harness);

    for (let pair = 1; pair <= 50; pair += 1) {
      const a = `r-a${pair}`;
      const b = `r-b${pair}`;
      await harness.execute(
        adding(
          `r-pair-${pair}`,
          workNode(a),
          workNode(b, [
            a,
          ]),
        ),
        THREAD,
      );
      await waitForParkedDone(harness, 2);
      await harness.execute(dropping(a, b), THREAD);
    }
    await harness.wake(THREAD);
    await harness.waitForIdle();
    await waitForParkedEmpty(harness);
    await harness.close();

    const keys = await storage.list('execution:');
    const goneKeys = keys.filter((k) => k.includes(':gone:'));
    const pathKeys = keys.filter((k) => k.includes(':path:'));
    const { rows, bytes } = measureSqlite(db);

    expect(pathKeys).toEqual([]);
    expect(goneKeys.length).toBeLessThanOrEqual(10);
    expect(rows).toBeLessThan(45);
    expect(bytes).toBeLessThan(25 * 1024);
  }, 3e4);
});

//#region Crash recovery (`mortal` storage)

interface CrashWorld {
  readonly storage: () => StorageAdapter;
  readonly alarm: FakeAlarm;
  readonly clock: Clock;
  readonly log: string[];
}

function comeUp(world: CrashWorld, dieAt = Number.POSITIVE_INFINITY) {
  const life: Life = {
    writes: 0,
    dieAt,
  };
  const harness = createHarness(mortal(world.storage(), life), {
    now: () => world.clock.t,
    log: world.log,
    isAlive: () => isAlive(life),
  });
  const wake = alarmWake({
    harness,
    alarms: {
      setAlarm: (at) => (isAlive(life) ? world.alarm.setAlarm(at) : undefined),
      deleteAlarm: () => (isAlive(life) ? world.alarm.deleteAlarm() : undefined),
    },
    now: () => world.clock.t,
  });
  return {
    harness,
    wake,
    life,
  };
}

for (const [name, make] of Object.entries(storages)) {
  describe(`crash-safe compaction on ${name}`, () => {
    it('resumes pending.compact cleanly when killed at any write during compaction, leaving zero orphaned keys', async () => {
      let isKilled = true;
      let crashPoints = 0;

      for (let dieAt = 1; isKilled; dieAt += 1) {
        const world: CrashWorld = {
          storage: make(),
          alarm: fakeAlarm(),
          clock: {
            t: 1e6,
          },
          log: [],
        };

        // Seed 3 completed & dropped A->B pairs and drain leftovers via wake.
        const setup = comeUp(world);
        await setup.harness.execute('go', THREAD);
        await waitForParkedEmpty(setup.harness);
        for (let i = 1; i <= 3; i += 1) {
          const a = `a${i}`;
          const b = `b${i}`;
          await setup.harness.execute(
            adding(
              `k${i}`,
              workNode(a),
              workNode(b, [
                a,
              ]),
            ),
            THREAD,
          );
          await waitForParkedDone(setup.harness, 2);
          await setup.harness.execute(dropping(a, b), THREAD);
        }
        await setup.harness.wake(THREAD);
        await setup.harness.waitForIdle();
        await waitForParkedEmpty(setup.harness);
        await setup.harness.close();
        world.clock.t += HOUR;

        // Attempt compaction on a process that dies at `dieAt`.
        const doomed = comeUp(world, dieAt);
        void doomed.harness.execute(compacting(), THREAD).catch(() => {});
        for (let i = 0; i < 100 && isAlive(doomed.life); i += 1) {
          await pause(1);
        }
        await pause(3);
        isKilled = !isAlive(doomed.life);
        doomed.wake.stop();
        if (isKilled) {
          crashPoints += 1;
        }

        // Rebuilt process recovers any in-flight `pending.compact` and finishes compaction.
        world.clock.t += HOUR;
        const recovered = comeUp(world);
        await recovered.harness.execute(compacting(), THREAD);

        // Verify zero orphaned historical keys remain.
        const remaining = await world.storage().list('execution:');
        const historical = remaining.filter((key) =>
          /:(addition|gone|dropped|cleared|path|trail):/.test(key),
        );
        expect({
          dieAt,
          historical,
        }).toEqual({
          dieAt,
          historical: [],
        });

        // Verify previously compacted key and path IDs can now be cleanly reused.
        const reuse = await recovered.harness.execute(adding('k1', workNode('a1')), THREAD);
        expect(reuse).toEqual({
          status: 'applied',
        });
        await waitForParkedDone(recovered.harness, 1);
        await recovered.harness.close();
      }

      // Must have exercised multiple distinct crash points (CAS pending + mid-sweep deletes + clear pending).
      expect(crashPoints).toBeGreaterThan(5);
    }, 6e4);
  });
}

//#endregion
