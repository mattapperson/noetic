import { describe, expect, test } from 'bun:test';
import assert from 'node:assert';
import type {
  ConnectionProvider,
  ConnectionTrigger,
  ObservationPlan,
  ObservationPlanRequest,
  ObservedRecord,
  TriggerUnobservableEventData,
} from '@noetic-tools/types';
import { isConnectionUnsatisfiedError, isNoeticConfigError } from '@noetic-tools/types';
import { z } from 'zod';
import { runCode } from '../../src/builders/step-builders';
import { createInMemoryConnection } from '../../src/connections/in-memory-connection';
import type { ConnectionFrameworkEventRecord } from '../../src/connections/registry';
import { createConnectionRuntime } from '../../src/connections/registry';
import { defineSource } from '../../src/connections/sources';
import type { TriggerDelivery, TriggerRunnerOptions } from '../../src/connections/triggers';
import { TriggerRunner, validateTriggers } from '../../src/connections/triggers';
import { AgentHarness } from '../../src/harness/agent-harness';
import { createInMemoryArtifactStore } from '../../src/runtime/in-memory-artifact-store';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { makeLLMResponse, makeStorage, sleep } from '../_helpers';

//#region Fixtures

interface Project {
  id: string;
  name: string;
  status: string;
  viewedAt?: string;
}

const INTERVAL = 6e4;

const PLAN: ObservationPlan = {
  version: 1,
  collections: [
    {
      name: 'project',
      list: {
        op: 'list_projects',
      },
      items: 'projects',
      id: 'id',
      complete: true,
    },
  ],
};

const ArgsSchema = z.object({
  id: z.string().optional(),
  cursor: z.string().optional(),
});

/** A connection Core knows nothing about: read operations over a set of records, and no events. */
function projectsWorld(options?: { pageSize?: number }): {
  readonly records: Map<string, Project>;
  readonly provider: ReturnType<typeof createInMemoryConnection>;
  readonly calls: (op: string) => number;
} {
  const records = new Map<string, Project>();
  const pageSize = options?.pageSize;
  // Counted here, not on the connection: each harness that connects gets a connection of its own.
  const counts = new Map<string, number>();
  const count = (op: string): void => {
    counts.set(op, (counts.get(op) ?? 0) + 1);
  };
  const provider = createInMemoryConnection({
    operations: {
      list_projects: {
        description: 'List every project.',
        effects: false,
        run: (args) => {
          count('list_projects');
          const all = [
            ...records.values(),
          ];
          if (pageSize === undefined) {
            return {
              projects: all,
            };
          }
          const start = Number(ArgsSchema.parse(args).cursor ?? '0');
          const next = start + pageSize;
          return {
            projects: all.slice(start, next),
            ...(next < all.length
              ? {
                  next: String(next),
                }
              : {}),
          };
        },
      },
      get_project: {
        description: 'One project by id.',
        effects: false,
        run: (args) => {
          count('get_project');
          return {
            ...records.get(ArgsSchema.parse(args).id ?? ''),
            owner: 'ada',
          };
        },
      },
      delete_project: {
        description: 'Delete a project.',
        effects: true,
        run: () => {
          count('delete_project');
          return {};
        },
      },
      touch: {
        description: 'Says nothing about whether it changes anything.',
        run: () => {
          count('touch');
          return {
            projects: [
              ...records.values(),
            ],
          };
        },
      },
    },
  });
  return {
    records,
    provider,
    calls: (op) => counts.get(op) ?? 0,
  };
}

function project(id: string, name = `Project ${id}`): Project {
  return {
    id,
    name,
    status: 'open',
  };
}

interface Rig {
  readonly runner: TriggerRunner;
  readonly runtime: ReturnType<typeof createConnectionRuntime>;
  readonly delivered: TriggerDelivery[];
  readonly errors: unknown[];
  readonly events: ConnectionFrameworkEventRecord[];
  readonly clock: {
    now: number;
  };
  readonly close: () => Promise<void>;
}

async function rig(
  connections: Readonly<Record<string, ConnectionProvider>>,
  triggers: ReadonlyArray<ConnectionTrigger>,
  options?: {
    storage?: ReturnType<typeof makeStorage>;
    observation?: TriggerRunnerOptions['observation'];
    clock?: {
      now: number;
    };
    /** Leave the runner unstarted, for what a host does before `start()`. */
    isIdle?: boolean;
  },
): Promise<Rig> {
  const storage = options?.storage ?? makeStorage();
  const events: ConnectionFrameworkEventRecord[] = [];
  const clock = options?.clock ?? {
    now: 1e9,
  };
  let runner: TriggerRunner | undefined;
  const runtime = createConnectionRuntime({
    connections,
    storage,
    artifacts: createInMemoryArtifactStore(),
    reconnectDelayMs: () => 5,
    onFrameworkEvent: (event) => {
      events.push(event);
      if (event.type === 'connection_changed') {
        runner?.connectionChanged();
      }
    },
  });
  await runtime.start();
  const delivered: TriggerDelivery[] = [];
  const errors: unknown[] = [];
  runner = new TriggerRunner({
    runtime,
    storage,
    triggers,
    now: () => clock.now,
    relistenDelayMs: () => 1,
    deliver: async (delivery) => {
      delivered.push(delivery);
    },
    onError: (_trigger, error) => {
      errors.push(error);
    },
    observation: {
      schedule: 'manual',
      ...options?.observation,
    },
  });
  if (!options?.isIdle) {
    await runner.start();
  }
  const started = runner;
  return {
    runner: started,
    runtime,
    delivered,
    errors,
    events,
    clock,
    close: async () => {
      await started.close();
      await runtime.close();
    },
  };
}

/** One round: let the interval pass, run what is due, and wait for the turns it started. */
async function round(r: Rig): Promise<Awaited<ReturnType<TriggerRunner['runDue']>>> {
  r.clock.now += INTERVAL;
  const result = await r.runner.runDue();
  await r.runner.idle();
  return result;
}

function observing(id: string, extra?: Partial<ConnectionTrigger>): ConnectionTrigger {
  return {
    id,
    connection: 'projects',
    event: 'record.*',
    input: 'event.type & " " & event.payload.id',
    observation: {
      intervalMs: INTERVAL,
      plans: {
        projects: PLAN,
      },
    },
    ...extra,
  };
}

function payloadOf(delivery: TriggerDelivery | undefined): ObservedRecord {
  assert(delivery !== undefined);
  return z
    .object({
      collection: z.string(),
      id: z.string(),
      record: z.unknown().optional(),
      detail: z.unknown().optional(),
    })
    .parse(delivery.event.payload);
}

function fakePlanner(answer: (request: ObservationPlanRequest, call: number) => unknown): {
  readonly requests: ObservationPlanRequest[];
  readonly planner: (request: ObservationPlanRequest) => Promise<unknown>;
} {
  const requests: ObservationPlanRequest[] = [];
  return {
    requests,
    planner: async (request) => {
      requests.push(request);
      return answer(request, requests.length);
    },
  };
}

async function until(predicate: () => boolean | Promise<boolean>, ms = 1e3): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await predicate())) {
    if (Date.now() > deadline) {
      throw new Error('timed out waiting');
    }
    await sleep(2);
  }
}

//#endregion

describe('a trigger on a connection with read operations and no events', () => {
  test('the first run takes a baseline and starts no turn', async () => {
    const world = projectsWorld();
    world.records.set('p1', project('p1'));
    world.records.set('p2', project('p2'));
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        observing('watch'),
      ],
    );
    const first = await round(r);
    expect(first.ran).toMatchObject([
      {
        connection: 'projects',
        outcome: 'baseline',
        events: 0,
      },
    ]);
    expect(r.delivered).toEqual([]);
    const second = await round(r);
    expect(second.ran).toMatchObject([
      {
        outcome: 'checked',
        events: 0,
      },
    ]);
    expect(r.delivered).toEqual([]);
    expect(r.runner.status('watch')).toMatchObject([
      {
        trigger: 'watch',
        connection: 'projects',
        source: 'observation',
        observation: {
          plan: 'ready',
          origin: 'supplied',
          baselined: true,
        },
      },
    ]);
    await r.close();
  });

  test('a created, an updated and a deleted record each start a turn, once', async () => {
    const world = projectsWorld();
    world.records.set('p1', project('p1'));
    world.records.set('p2', project('p2'));
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        observing('watch'),
      ],
    );
    await round(r);
    world.records.set('p3', project('p3'));
    world.records.set('p1', project('p1', 'Renamed'));
    world.records.delete('p2');
    const result = await round(r);
    expect(result.ran).toMatchObject([
      {
        outcome: 'checked',
        events: 3,
      },
    ]);
    expect(r.delivered.map((d) => d.input).sort()).toEqual([
      'record.created p3',
      'record.deleted p2',
      'record.updated p1',
    ]);
    const created = r.delivered.find((d) => d.event.type === 'record.created');
    expect(payloadOf(created)).toEqual({
      collection: 'project',
      id: 'p3',
      record: project('p3'),
    });
    expect(created?.connection).toBe('projects');
    expect(created?.messageId.startsWith('projects:watch:')).toBe(true);
    const deleted = r.delivered.find((d) => d.event.type === 'record.deleted');
    expect(payloadOf(deleted)).toEqual({
      collection: 'project',
      id: 'p2',
    });
    // Nothing changed since: nothing more is delivered.
    await round(r);
    expect(r.delivered).toHaveLength(3);
    // The same record made again, with the same content, is a new event.
    world.records.set('p2', project('p2'));
    await round(r);
    expect(r.delivered.map((d) => d.input)).toContain('record.created p2');
    expect(await r.runner.outcomes('watch')).toHaveLength(4);
    await r.close();
  });

  test('a listing that is not complete reports no deletions', async () => {
    const world = projectsWorld();
    world.records.set('p1', project('p1'));
    const [collection] = PLAN.collections;
    assert(collection !== undefined);
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        observing('watch', {
          observation: {
            intervalMs: INTERVAL,
            plans: {
              projects: {
                version: 1,
                collections: [
                  {
                    ...collection,
                    complete: false,
                  },
                ],
              },
            },
          },
        }),
      ],
    );
    await round(r);
    world.records.delete('p1');
    world.records.set('p2', project('p2'));
    await round(r);
    expect(r.delivered.map((d) => d.input)).toEqual([
      'record.created p2',
    ]);
    await r.close();
  });

  test('only the watched fields count as a change', async () => {
    const world = projectsWorld();
    world.records.set('p1', project('p1'));
    const [collection] = PLAN.collections;
    assert(collection !== undefined);
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        observing('watch', {
          observation: {
            intervalMs: INTERVAL,
            plans: {
              projects: {
                version: 1,
                collections: [
                  {
                    ...collection,
                    ignore: [
                      'viewedAt',
                    ],
                  },
                ],
              },
            },
          },
        }),
      ],
    );
    await round(r);
    world.records.set('p1', {
      ...project('p1'),
      viewedAt: 'just now',
    });
    await round(r);
    expect(r.delivered).toEqual([]);
    world.records.set('p1', {
      ...project('p1'),
      status: 'closed',
    });
    await round(r);
    expect(r.delivered.map((d) => d.input)).toEqual([
      'record.updated p1',
    ]);
    await r.close();
  });

  test('the plan names how to fetch more about a record', async () => {
    const world = projectsWorld();
    const [collection] = PLAN.collections;
    assert(collection !== undefined);
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        observing('watch', {
          observation: {
            intervalMs: INTERVAL,
            plans: {
              projects: {
                version: 1,
                collections: [
                  {
                    ...collection,
                    detail: {
                      op: 'get_project',
                      idArgument: 'id',
                    },
                  },
                ],
              },
            },
          },
        }),
      ],
    );
    await round(r);
    world.records.set('p1', project('p1'));
    await round(r);
    expect(payloadOf(r.delivered[0]).detail).toEqual({
      ...project('p1'),
      owner: 'ada',
    });
    await r.close();
  });

  test('baseline: "emit" starts a turn for each record already there', async () => {
    const world = projectsWorld();
    world.records.set('p1', project('p1'));
    world.records.set('p2', project('p2'));
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        observing('watch', {
          observation: {
            intervalMs: INTERVAL,
            baseline: 'emit',
            plans: {
              projects: PLAN,
            },
          },
        }),
      ],
    );
    await round(r);
    expect(r.delivered.map((d) => d.input).sort()).toEqual([
      'record.created p1',
      'record.created p2',
    ]);
    await round(r);
    expect(r.delivered).toHaveLength(2);
    await r.close();
  });

  test('a collection named in the event gets that collection only, under its own name', async () => {
    const world = projectsWorld();
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        observing('made', {
          event: 'project.created',
        }),
        observing('other', {
          event: 'invoice.created',
        }),
      ],
    );
    await round(r);
    world.records.set('p1', project('p1'));
    world.records.delete('p1');
    world.records.set('p2', project('p2'));
    await round(r);
    expect(r.delivered.map((d) => `${d.trigger} ${d.input}`)).toEqual([
      'made project.created p2',
    ]);
    expect(r.runner.status('other')).toMatchObject([
      {
        source: 'none',
      },
    ]);
    expect(r.runner.status('other')[0]?.reason).toContain("'invoice'");
    await r.close();
  });
});

describe('sharing and stopping', () => {
  test('two triggers on one connection share one observation', async () => {
    const world = projectsWorld();
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        observing('a'),
        observing('b', {
          event: 'record.created',
          filter: 'event.payload.record.status = "open"',
        }),
      ],
    );
    await round(r);
    expect(world.calls('list_projects')).toBe(1);
    world.records.set('p1', project('p1'));
    world.records.set('p2', {
      ...project('p2'),
      status: 'closed',
    });
    await round(r);
    expect(world.calls('list_projects')).toBe(2);
    expect(r.delivered.map((d) => `${d.trigger} ${d.input}`).sort()).toEqual([
      'a record.created p1',
      'a record.created p2',
      'b record.created p1',
    ]);
    await r.close();
  });

  test('a trigger added later shares the observation and hears only what comes after', async () => {
    const world = projectsWorld();
    world.records.set('p1', project('p1'));
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        observing('a'),
      ],
    );
    await round(r);
    await r.runner.add(observing('late'));
    world.records.set('p2', project('p2'));
    await round(r);
    expect(world.calls('list_projects')).toBe(2);
    expect(r.delivered.map((d) => `${d.trigger} ${d.input}`).sort()).toEqual([
      'a record.created p2',
      'late record.created p2',
    ]);
    await r.close();
  });

  test('nothing is polled without a trigger, and removing the last one stops it', async () => {
    const world = projectsWorld();
    const r = await rig(
      {
        projects: world.provider,
      },
      [],
    );
    await round(r);
    expect(world.calls('list_projects')).toBe(0);
    expect(await r.runner.nextDue()).toBeUndefined();
    await r.runner.add(observing('a'));
    await r.runner.add(observing('b'));
    await round(r);
    expect(world.calls('list_projects')).toBe(1);
    expect(await r.runner.remove('a')).toBe(true);
    await round(r);
    expect(world.calls('list_projects')).toBe(2);
    expect(await r.runner.remove('b')).toBe(true);
    world.records.set('p1', project('p1'));
    const after = await round(r);
    expect(after.ran).toEqual([]);
    expect(world.calls('list_projects')).toBe(2);
    expect(await r.runner.nextDue()).toBeUndefined();
    expect(r.runner.status()).toEqual([]);
    // A trigger added afterwards starts from a baseline of its own.
    await r.runner.add(observing('c'));
    await round(r);
    expect(r.delivered).toEqual([]);
    await r.close();
  });

  test('on its own timers the runner polls without being asked, and stops with its trigger', async () => {
    const world = projectsWorld();
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        observing('watch', {
          observation: {
            intervalMs: 15,
            plans: {
              projects: PLAN,
            },
          },
        }),
      ],
      {
        observation: {
          schedule: 'timer',
        },
        clock: {
          get now(): number {
            return Date.now();
          },
        },
      },
    );
    await until(() => world.calls('list_projects') >= 1);
    world.records.set('p1', project('p1'));
    await until(() => r.delivered.length === 1);
    expect(r.delivered[0]?.input).toBe('record.created p1');
    await r.runner.remove('watch');
    const calls = world.calls('list_projects');
    await sleep(60);
    expect(world.calls('list_projects')).toBe(calls);
    await r.close();
  });
});

describe('observation plans', () => {
  test('a plan that names an operation with effects is never run', async () => {
    const world = projectsWorld();
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        observing('watch', {
          observation: {
            intervalMs: INTERVAL,
            plans: {
              projects: {
                version: 1,
                collections: [
                  {
                    name: 'project',
                    list: {
                      op: 'delete_project',
                    },
                    id: 'id',
                  },
                ],
              },
            },
          },
        }),
      ],
    );
    const result = await round(r);
    expect(result.ran).toMatchObject([
      {
        connection: 'projects',
        outcome: 'unobservable',
      },
    ]);
    expect(world.calls('delete_project')).toBe(0);
    const [status] = r.runner.status('watch');
    expect(status?.source).toBe('none');
    expect(status?.reason).toContain("'delete_project'");
    expect(status?.reason).toContain('effects');
    expect(r.errors.length).toBeGreaterThan(0);
    await r.close();
  });

  test('a generated plan is checked, sent back once with what was wrong, then given up on', async () => {
    const world = projectsWorld();
    const { requests, planner } = fakePlanner((_request, call) =>
      call === 1
        ? {
            version: 1,
            collections: [
              {
                name: 'project',
                list: {
                  op: 'delete_project',
                },
                id: 'id',
              },
            ],
          }
        : {
            version: 1,
            collections: [
              {
                name: 'project',
                // Says nothing about its effects: a generated plan may not use it.
                list: {
                  op: 'touch',
                },
                items: 'projects',
                id: 'id',
              },
            ],
          },
    );
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        observing('watch', {
          observation: {
            intervalMs: INTERVAL,
            instructions: 'Tell me about new projects.',
          },
        }),
      ],
      {
        observation: {
          planner,
        },
      },
    );
    await round(r);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.connection).toBe('projects');
    expect(requests[0]?.operations.map((op) => op.name).sort()).toEqual([
      'get_project',
      'list_projects',
    ]);
    expect(requests[0]?.events).toEqual([
      'record.*',
    ]);
    expect(requests[0]?.instructions).toEqual([
      'Tell me about new projects.',
    ]);
    expect(requests[0]?.problems).toEqual([]);
    expect(requests[1]?.problems.join(' ')).toContain("'delete_project'");
    expect(world.calls('delete_project')).toBe(0);
    expect(world.calls('touch')).toBe(0);
    // It does not ask the model again on every poll.
    await round(r);
    await round(r);
    expect(requests).toHaveLength(2);
    expect(r.runner.status('watch')).toMatchObject([
      {
        source: 'none',
        observation: {
          plan: 'failed',
        },
      },
    ]);
    await r.close();
  });

  test('a supplied plan may name an operation that says nothing about its effects', async () => {
    const world = projectsWorld();
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        observing('watch', {
          observation: {
            intervalMs: INTERVAL,
            plans: {
              projects: {
                version: 1,
                collections: [
                  {
                    name: 'project',
                    list: {
                      op: 'touch',
                    },
                    items: 'projects',
                    id: 'id',
                  },
                ],
              },
            },
          },
        }),
      ],
    );
    await round(r);
    world.records.set('p1', project('p1'));
    await round(r);
    expect(r.delivered.map((d) => d.input)).toEqual([
      'record.created p1',
    ]);
    await r.close();
  });

  test('the model writes the plan once; polls after that make no model call', async () => {
    const world = projectsWorld();
    const { requests, planner } = fakePlanner(() => PLAN);
    const storage = makeStorage();
    const clock = {
      now: 1e9,
    };
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        observing('watch', {
          observation: {
            intervalMs: INTERVAL,
          },
        }),
      ],
      {
        storage,
        clock,
        observation: {
          planner,
        },
      },
    );
    await round(r);
    world.records.set('p1', project('p1'));
    await round(r);
    await round(r);
    expect(requests).toHaveLength(1);
    expect(r.delivered.map((d) => d.input)).toEqual([
      'record.created p1',
    ]);
    expect(r.runner.status('watch')).toMatchObject([
      {
        observation: {
          plan: 'ready',
          origin: 'generated',
        },
      },
    ]);
    await r.close();
    // The plan is kept with the harness's storage: a later process has no need of the model.
    const later = await rig(
      {
        projects: world.provider,
      },
      [
        observing('watch', {
          observation: {
            intervalMs: INTERVAL,
          },
        }),
      ],
      {
        storage,
        clock,
      },
    );
    world.records.set('p2', project('p2'));
    await round(later);
    expect(later.delivered.map((d) => d.input)).toEqual([
      'record.created p2',
    ]);
    await later.close();
  });

  test('a manifest change marks a generated plan stale, and the next run writes it again', async () => {
    const world = projectsWorld();
    world.records.set('p1', project('p1'));
    const { requests, planner } = fakePlanner(() => PLAN);
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        observing('watch', {
          observation: {
            intervalMs: INTERVAL,
          },
        }),
      ],
      {
        observation: {
          planner,
        },
      },
    );
    await round(r);
    expect(requests).toHaveLength(1);
    world.provider.connection.updateManifest({
      operations: {
        list_projects: {
          description: 'List every project.',
          effects: false,
          inputSchema: {
            type: 'object',
            properties: {
              archived: {
                type: 'boolean',
              },
            },
          },
          run: () => ({
            projects: [
              ...world.records.values(),
            ],
          }),
        },
      },
    });
    await until(() => r.runner.status('watch')[0]?.observation?.plan === 'stale');
    expect(requests).toHaveLength(1);
    world.records.set('p2', project('p2'));
    await round(r);
    expect(requests).toHaveLength(2);
    expect(r.runner.status('watch')[0]?.observation?.plan).toBe('ready');
    // The collection is read the same way, so its snapshot stands: only the new record is news.
    expect(r.delivered.map((d) => d.input)).toEqual([
      'record.created p2',
    ]);
    await r.close();
  });

  test('without a model or a supplied plan the connection is reported, not thrown', async () => {
    const world = projectsWorld();
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        observing('watch', {
          observation: undefined,
        }),
      ],
    );
    const result = await round(r);
    expect(result.ran).toMatchObject([
      {
        connection: 'projects',
        outcome: 'unobservable',
      },
    ]);
    const [status] = r.runner.status('watch');
    expect(status).toMatchObject({
      trigger: 'watch',
      connection: 'projects',
      source: 'none',
    });
    expect(status?.reason).toContain('plan');
    const reported = r.events.filter((event) => event.type === 'trigger_unobservable');
    expect(reported).toHaveLength(1);
    expect(reported[0]?.data).toMatchObject({
      trigger: 'watch',
      connection: 'projects',
    } satisfies Partial<TriggerUnobservableEventData>);
    expect(world.calls('list_projects')).toBe(0);
    await r.close();
  });

  test('a connection with no events and no read operations is reported, not thrown', async () => {
    const provider = createInMemoryConnection({
      operations: {
        send: {
          effects: true,
          run: () => ({}),
        },
      },
    });
    const r = await rig(
      {
        outbox: provider,
      },
      [
        {
          id: 'all',
          connection: '*',
          event: '*',
          input: 'event',
        },
      ],
    );
    await round(r);
    expect(r.runner.status('all')).toMatchObject([
      {
        connection: 'outbox',
        source: 'none',
      },
    ]);
    expect(r.runner.status('all')[0]?.reason).toContain('read');
    expect(r.events.filter((event) => event.type === 'trigger_unobservable')).toHaveLength(1);
    await r.close();
  });
});

describe('a host that wakes, does bounded work and goes', () => {
  test('a later process resumes from the stored checkpoint, and only what is due runs', async () => {
    const world = projectsWorld();
    world.records.set('p1', project('p1'));
    const storage = makeStorage();
    const clock = {
      now: 1e9,
    };
    const triggers = [
      observing('watch'),
    ];
    const first = await rig(
      {
        projects: world.provider,
      },
      triggers,
      {
        storage,
        clock,
      },
    );
    expect((await first.runner.runDue()).ran).toMatchObject([
      {
        outcome: 'baseline',
      },
    ]);
    expect(await first.runner.nextDue()).toBe(clock.now + INTERVAL);
    await first.close();

    world.records.set('p2', project('p2'));
    const second = await rig(
      {
        projects: world.provider,
      },
      triggers,
      {
        storage,
        clock,
      },
    );
    // Woken early: nothing is due, nothing is read.
    const early = await second.runner.runDue();
    expect(early.ran).toEqual([]);
    expect(early.nextDueAt).toBe(clock.now + INTERVAL);
    expect(world.calls('list_projects')).toBe(1);
    clock.now += INTERVAL;
    const due = await second.runner.runDue();
    await second.runner.idle();
    expect(due.ran).toMatchObject([
      {
        outcome: 'checked',
        events: 1,
      },
    ]);
    expect(due.more).toBe(false);
    expect(second.delivered.map((d) => d.input)).toEqual([
      'record.created p2',
    ]);
    await second.close();
  });

  test('a wake that runs out of budget stops, and the next one goes on from that page', async () => {
    const world = projectsWorld({
      pageSize: 2,
    });
    for (const id of [
      'p1',
      'p2',
      'p3',
      'p4',
      'p5',
    ]) {
      world.records.set(id, project(id));
    }
    const [collection] = PLAN.collections;
    assert(collection !== undefined);
    const triggers = [
      observing('watch', {
        observation: {
          intervalMs: INTERVAL,
          plans: {
            projects: {
              version: 1,
              collections: [
                {
                  ...collection,
                  pagination: {
                    kind: 'cursor',
                    argument: 'cursor',
                    next: 'next',
                  },
                },
              ],
            },
          },
        },
      }),
    ];
    const storage = makeStorage();
    const clock = {
      now: 1e9,
    };
    const first = await rig(
      {
        projects: world.provider,
      },
      triggers,
      {
        storage,
        clock,
      },
    );
    const baseline = await first.runner.runDue();
    expect(baseline.ran).toMatchObject([
      {
        outcome: 'baseline',
        calls: 3,
      },
    ]);
    world.records.set('p1', project('p1', 'Renamed'));
    world.records.set('p6', project('p6'));
    clock.now += INTERVAL;
    const cut = await first.runner.runDue({
      maxCalls: 1,
    });
    await first.runner.idle();
    expect(cut.ran).toMatchObject([
      {
        outcome: 'partial',
        calls: 1,
      },
    ]);
    expect(cut.more).toBe(true);
    expect(first.delivered.map((d) => d.input)).toEqual([
      'record.updated p1',
    ]);
    await first.close();

    const second = await rig(
      {
        projects: world.provider,
      },
      triggers,
      {
        storage,
        clock,
      },
    );
    const rest = await second.runner.runDue();
    await second.runner.idle();
    expect(rest.ran).toMatchObject([
      {
        outcome: 'checked',
        calls: 2,
      },
    ]);
    expect(rest.more).toBe(false);
    // Three pages to take the baseline, one before the cut, two after it: page one is not read again.
    expect(world.calls('list_projects')).toBe(6);
    expect(second.delivered.map((d) => d.input)).toEqual([
      'record.created p6',
    ]);
    await second.close();
  });
});

describe('wildcards', () => {
  const DeploySchema = z.object({
    service: z.string(),
  });

  test('connection "*" and event "*" take native events where there are some and observe where there are none', async () => {
    const world = projectsWorld();
    const deploys = defineSource({
      events: {
        'deploy.failed': DeploySchema,
      },
    });
    const r = await rig(
      {
        projects: world.provider,
        deploys,
      },
      [
        {
          id: 'proactive',
          connection: '*',
          event: '*',
          input: 'event.connection & " " & event.type',
          observation: {
            intervalMs: INTERVAL,
            plans: {
              projects: PLAN,
            },
          },
        },
      ],
    );
    await round(r);
    expect(
      r.runner
        .status('proactive')
        .map((s) => `${s.connection} ${s.source} ${s.events.join(',')}`)
        .sort(),
    ).toEqual([
      'deploys events deploy.failed',
      'projects observation *',
    ]);
    await deploys.emit({
      type: 'deploy.failed',
      id: 'd1',
      payload: {
        service: 'api',
      },
    });
    world.records.set('p1', project('p1'));
    await round(r);
    expect(r.delivered.map((d) => d.input).sort()).toEqual([
      'deploys deploy.failed',
      'projects record.created',
    ]);
    expect(r.delivered.map((d) => d.messageId).sort()[0]).toBe('deploys:proactive:d1');
    const outcomes = await r.runner.outcomes('proactive');
    expect(outcomes.map((o) => `${o.connection} ${o.status}`).sort()).toEqual([
      'deploys delivered',
      'projects delivered',
    ]);
    // Removing it clears what it kept for every connection.
    await r.runner.remove('proactive');
    expect(await r.runner.outcomes('proactive')).toEqual([]);
    await r.close();
  });

  test('an event glob listens to each native event it matches', async () => {
    const mail = createInMemoryConnection({
      events: {
        'message.created': {},
        'message.deleted': {},
        'folder.created': {},
      },
    });
    const r = await rig(
      {
        mail,
      },
      [
        {
          id: 'messages',
          connection: 'mail',
          event: 'message.*',
          input: 'event.type',
        },
      ],
    );
    expect(r.runner.status('messages')[0]?.events.slice().sort()).toEqual([
      'message.created',
      'message.deleted',
    ]);
    await sleep(5);
    mail.connection.emit('message.created', {});
    mail.connection.emit('folder.created', {});
    mail.connection.emit('message.deleted', {});
    await until(() => r.delivered.length === 2);
    await sleep(10);
    expect(r.delivered.map((d) => d.input).sort()).toEqual([
      'message.created',
      'message.deleted',
    ]);
    await r.close();
  });

  test('a wildcard trigger covers a connection that is ready only later', async () => {
    const world = projectsWorld();
    let fail = true;
    const late: ConnectionProvider = {
      connect: async (opts) => {
        if (fail) {
          throw new Error('not yet');
        }
        return world.provider.connect(opts);
      },
    };
    const r = await rig(
      {
        projects: late,
      },
      [
        {
          id: 'proactive',
          connection: '*',
          event: '*',
          input: 'event.type & " " & event.payload.id',
          observation: {
            intervalMs: INTERVAL,
            plans: {
              projects: PLAN,
            },
          },
        },
      ],
    );
    expect(r.runner.status('proactive')).toEqual([]);
    fail = false;
    await until(() => r.runner.status('proactive').length === 1);
    await round(r);
    world.records.set('p1', project('p1'));
    await round(r);
    expect(r.delivered.map((d) => d.input)).toEqual([
      'record.created p1',
    ]);
    await r.close();
  });

  test('a plain trigger still fails at start on an event its connection cannot give', async () => {
    const deploys = defineSource({
      events: {
        'deploy.failed': DeploySchema,
      },
    });
    const storage = makeStorage();
    const runtime = createConnectionRuntime({
      connections: {
        deploys,
      },
      storage,
      artifacts: createInMemoryArtifactStore(),
    });
    await runtime.start();
    const runner = new TriggerRunner({
      runtime,
      storage,
      triggers: [
        {
          id: 'x',
          connection: 'deploys',
          event: 'deploy.succeeded',
          input: () => '',
        },
      ],
      deliver: async () => undefined,
    });
    let error: unknown;
    try {
      await runner.start();
    } catch (e) {
      error = e;
    }
    expect(isConnectionUnsatisfiedError(error)).toBe(true);
    await runner.close();
    await runtime.close();
  });
});

describe('when a read goes wrong', () => {
  test('a page cursor that died between two runs does not stop the observation', async () => {
    const records = new Map<string, Project>();
    for (let i = 0; i < 6; i++) {
      records.set(`p${i}`, project(`p${i}`));
    }
    let generation = 0;
    const provider = createInMemoryConnection({
      operations: {
        list_projects: {
          description: 'List projects, two at a time.',
          effects: false,
          run: (args) => {
            const { cursor } = ArgsSchema.parse(args);
            const all = [
              ...records.values(),
            ];
            const [gen, at] = (cursor ?? `${generation}:0`).split(':');
            if (Number(gen) !== generation) {
              throw new Error('cursor expired');
            }
            const start = Number(at);
            return {
              projects: all.slice(start, start + 2),
              ...(start + 2 < all.length
                ? {
                    next: `${generation}:${start + 2}`,
                  }
                : {}),
            };
          },
        },
      },
    });
    const [collection] = PLAN.collections;
    assert(collection);
    const r = await rig(
      {
        projects: provider,
      },
      [
        observing('watch', {
          observation: {
            intervalMs: INTERVAL,
            plans: {
              projects: {
                version: 1,
                collections: [
                  {
                    ...collection,
                    pagination: {
                      kind: 'cursor',
                      argument: 'cursor',
                      next: 'next',
                    },
                  },
                ],
              },
            },
          },
        }),
      ],
    );
    await r.runner.runDue();
    r.clock.now += INTERVAL;
    const cut = await r.runner.runDue({
      maxCalls: 1,
    });
    expect(cut.ran[0]?.outcome).toBe('partial');
    // The server forgets its cursors, as one that restarted does.
    generation = 1;
    records.set('new', project('new'));
    const failed = await round(r);
    expect(failed.ran[0]?.outcome).toBe('failed');
    const recovered = await round(r);
    expect(recovered.ran[0]?.outcome).toBe('checked');
    expect(r.delivered.map((delivery) => delivery.input)).toEqual([
      'record.created new',
    ]);
    await r.close();
  });

  test('a collection that fails does not keep the others from being read, and the status says so', async () => {
    const records = new Map<string, Project>();
    let failing = false;
    const provider = createInMemoryConnection({
      operations: {
        list_a: {
          description: 'List a.',
          effects: false,
          run: () => ({
            items: [
              ...records.values(),
            ],
          }),
        },
        list_b: {
          description: 'List b.',
          effects: false,
          run: () => {
            if (failing) {
              throw new Error('b is down');
            }
            return {
              items: [],
            };
          },
        },
      },
    });
    const r = await rig(
      {
        projects: provider,
      },
      [
        observing('watch', {
          observation: {
            intervalMs: INTERVAL,
            plans: {
              projects: {
                version: 1,
                collections: [
                  {
                    name: 'a',
                    list: {
                      op: 'list_a',
                    },
                    items: 'items',
                    id: 'id',
                    complete: true,
                  },
                  {
                    name: 'b',
                    list: {
                      op: 'list_b',
                    },
                    items: 'items',
                    id: 'id',
                  },
                ],
              },
            },
          },
        }),
      ],
    );
    await round(r);
    failing = true;
    for (let i = 0; i < 3; i++) {
      records.set(`n${i}`, project(`n${i}`));
      const result = await round(r);
      expect(result.ran[0]).toMatchObject({
        outcome: 'failed',
        events: 1,
      });
    }
    expect(r.delivered.map((delivery) => delivery.input)).toEqual([
      'record.created n0',
      'record.created n1',
      'record.created n2',
    ]);
    expect(r.runner.status('watch')[0]?.observation?.lastError).toContain('b is down');
    failing = false;
    expect((await round(r)).ran[0]?.outcome).toBe('checked');
    expect(r.runner.status('watch')[0]?.observation?.lastError).toBeUndefined();
    expect(r.delivered).toHaveLength(3);
    await r.close();
  });

  test('a generated plan that does not fit what the connection returns is recorded, and the planner is not asked on every wake', async () => {
    const provider = createInMemoryConnection({
      operations: {
        list_a: {
          description: 'List a.',
          effects: false,
          run: () => ({
            somethingElse: 1,
          }),
        },
      },
    });
    const storage = makeStorage();
    const clock = {
      now: 1e9,
    };
    const { requests, planner } = fakePlanner(() => ({
      version: 1,
      collections: [
        {
          name: 'a',
          list: {
            op: 'list_a',
          },
          items: 'items',
          id: 'id',
        },
      ],
    }));
    for (let wake = 0; wake < 3; wake++) {
      const r = await rig(
        {
          projects: provider,
        },
        [
          observing('watch', {
            observation: {
              intervalMs: INTERVAL,
            },
          }),
        ],
        {
          storage,
          clock,
          observation: {
            planner,
          },
        },
      );
      const result = await round(r);
      expect(result.ran[0]?.outcome).toBe('unobservable');
      expect(r.runner.status('watch')[0]).toMatchObject({
        source: 'none',
        observation: {
          plan: 'failed',
        },
      });
      await r.close();
    }
    // Asked once, sent back once, and never again.
    expect(requests).toHaveLength(2);
  });

  test('a budget also bounds the detail reads, and the runs that follow finish the page without repeating them', async () => {
    const world = projectsWorld();
    for (let i = 0; i < 8; i++) {
      world.records.set(`p${i}`, project(`p${i}`));
    }
    const [collection] = PLAN.collections;
    assert(collection);
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        observing('watch', {
          observation: {
            intervalMs: INTERVAL,
            baseline: 'emit',
            plans: {
              projects: {
                version: 1,
                collections: [
                  {
                    ...collection,
                    detail: {
                      op: 'get_project',
                      idArgument: 'id',
                    },
                  },
                ],
              },
            },
          },
        }),
      ],
    );
    const first = await r.runner.runDue({
      maxCalls: 3,
    });
    expect(first.more).toBe(true);
    expect(first.ran[0]).toMatchObject({
      outcome: 'partial',
      calls: 3,
    });
    for (
      let run = 0;
      run < 10 &&
      (
        await r.runner.runDue({
          maxCalls: 3,
        })
      ).more;
      run++
    ) {
      // Each run does a little more.
    }
    await r.runner.idle();
    expect(r.delivered.map((delivery) => delivery.input).sort()).toEqual(
      [
        ...world.records.keys(),
      ].map((id) => `record.created ${id}`),
    );
    // One detail read per record, however many runs it took.
    expect(world.calls('get_project')).toBe(8);
    await r.close();
  });

  test('a second process on the same storage does not deliver a change the first already did', async () => {
    const world = projectsWorld();
    world.records.set('p1', project('p1'));
    const storage = makeStorage();
    const clock = {
      now: 1e9,
    };
    const connections = {
      projects: world.provider,
    };
    const options = {
      storage,
      clock,
    };
    const a = await rig(
      connections,
      [
        observing('watch'),
      ],
      options,
    );
    // Started before the first has read anything, so what it loaded is out of date.
    const b = await rig(
      connections,
      [
        observing('watch'),
      ],
      options,
    );
    await a.runner.runDue();
    world.records.set('p2', project('p2'));
    clock.now += INTERVAL;
    await a.runner.runDue();
    await a.runner.idle();
    await b.runner.runDue();
    await b.runner.idle();
    expect(
      [
        ...a.delivered,
        ...b.delivered,
      ].map((delivery) => delivery.input),
    ).toEqual([
      'record.created p2',
    ]);
    await a.close();
    await b.close();
  });

  test('a removal cut short leaves no snapshot for the next trigger to report against', async () => {
    const world = projectsWorld();
    world.records.set('p1', project('p1'));
    const inner = makeStorage();
    let failing = false;
    const storage: ReturnType<typeof makeStorage> = {
      ...inner,
      delete: async (key) => {
        if (failing && key.includes('/checkpoint')) {
          throw new Error('the store is down');
        }
        return inner.delete(key);
      },
      set: async (key, value) => {
        if (failing && key.includes('/checkpoint')) {
          throw new Error('the store is down');
        }
        return inner.set(key, value);
      },
    };
    const clock = {
      now: 1e9,
    };
    const connections = {
      projects: world.provider,
    };
    const a = await rig(connections, [], {
      storage,
      clock,
    });
    await a.runner.add(observing('watch'));
    await round(a);
    failing = true;
    await a.runner.remove('watch').catch(() => undefined);
    await a.close();
    failing = false;
    for (const key of await inner.list('noetic/connections/triggers')) {
      await inner.delete(key);
    }
    world.records.set('p2', project('p2'));
    const b = await rig(
      connections,
      [
        observing('watch'),
      ],
      {
        storage,
        clock,
      },
    );
    expect((await round(b)).ran[0]).toMatchObject({
      events: 0,
    });
    expect(b.delivered).toHaveLength(0);
    await b.close();
  });

  test('a listing that is not complete is remembered up to a limit, and a collection the plan dropped is forgotten', async () => {
    const records = new Map<string, Project>();
    for (let i = 0; i < 1e4; i++) {
      records.set(`r${i}`, project(`r${i}`));
    }
    const provider = createInMemoryConnection({
      operations: {
        list_projects: {
          description: 'List the newest projects.',
          effects: false,
          run: () => ({
            projects: [
              ...records.values(),
            ],
          }),
        },
      },
    });
    const [collection] = PLAN.collections;
    assert(collection);
    const storage = makeStorage();
    const planFor = (name: string): ObservationPlan => ({
      version: 1,
      collections: [
        {
          ...collection,
          name,
          complete: false,
        },
      ],
    });
    const SnapshotSchema = z.object({
      records: z.record(z.string(), z.string()),
    });
    const a = await rig(
      {
        projects: provider,
      },
      [
        observing('watch', {
          observation: {
            intervalMs: INTERVAL,
            plans: {
              projects: planFor('project'),
            },
          },
        }),
      ],
      {
        storage,
      },
    );
    await round(a);
    records.clear();
    for (let i = 0; i < 10; i++) {
      records.set(`new${i}`, project(`new${i}`));
    }
    await round(a);
    const kept = SnapshotSchema.parse(
      await storage.get('noetic/connections/observations/projects/snapshot/project'),
    );
    expect(Object.keys(kept.records)).toHaveLength(1e4);
    expect(kept.records).toHaveProperty('new9');
    await a.close();

    const b = await rig(
      {
        projects: provider,
      },
      [
        observing('watch', {
          observation: {
            intervalMs: INTERVAL,
            plans: {
              projects: planFor('task'),
            },
          },
        }),
      ],
      {
        storage,
        clock: a.clock,
      },
    );
    await round(b);
    expect(await storage.list('noetic/connections/observations/projects/snapshot/')).toEqual([
      'noetic/connections/observations/projects/snapshot/task',
    ]);
    await b.close();
  });

  test('a trigger that cannot take a change does not make the others hear it twice, nor hold up what follows for good', async () => {
    const world = projectsWorld();
    world.records.set('p1', project('p1'));
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        observing('good'),
        observing('bad', {
          filter: (event) => {
            const { id } = z
              .object({
                id: z.string(),
              })
              .parse(event.payload);
            if (id === 'p2') {
              throw new Error('poison');
            }
            return true;
          },
        }),
      ],
    );
    await round(r);
    world.records.set('p2', project('p2'));
    world.records.set('p3', project('p3'));
    const heardBy = (trigger: string): string[] =>
      r.delivered
        .filter((delivery) => delivery.trigger === trigger)
        .map((delivery) => delivery.input)
        .sort();
    for (let i = 0; i < 8 && heardBy('bad').length === 0; i++) {
      await round(r);
      await sleep(20);
    }
    await round(r);
    expect(heardBy('good')).toEqual([
      'record.created p2',
      'record.created p3',
    ]);
    // The change it could not take is given up on, and the one after it arrives.
    expect(heardBy('bad')).toEqual([
      'record.created p3',
    ]);
    await r.close();
  });

  test('every change is reported while another collection of the plan keeps failing, from the first reading on', async () => {
    const records = new Map<string, Project>([
      [
        'p1',
        project('p1'),
      ],
    ]);
    const world = {
      records,
      provider: createInMemoryConnection({
        operations: {
          list_projects: {
            description: 'List every project.',
            effects: false,
            run: () => ({
              projects: [
                ...records.values(),
              ],
            }),
          },
          list_tasks: {
            description: 'List every task.',
            effects: false,
            run: () => {
              throw new Error('tasks are down');
            },
          },
        },
      }),
    };
    const [collection] = PLAN.collections;
    assert(collection);
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        observing('watch', {
          observation: {
            intervalMs: INTERVAL,
            plans: {
              projects: {
                version: 1,
                collections: [
                  collection,
                  {
                    name: 'task',
                    list: {
                      op: 'list_tasks',
                    },
                    items: 'tasks',
                    id: 'id',
                  },
                ],
              },
            },
          },
        }),
      ],
    );
    expect((await round(r)).ran[0]?.outcome).toBe('failed');
    for (const status of [
      'closed',
      'open',
      'closed',
      'open',
    ]) {
      world.records.set('p1', {
        ...project('p1'),
        status,
      });
      await round(r);
    }
    expect(r.delivered.map((delivery) => delivery.input)).toEqual([
      'record.updated p1',
      'record.updated p1',
      'record.updated p1',
      'record.updated p1',
    ]);
    await r.close();
  });

  test('a plan that cannot be written again for a later trigger leaves the working one in use', async () => {
    const world = projectsWorld();
    world.records.set('p1', project('p1'));
    const { requests, planner } = fakePlanner((_request, call) =>
      call === 1 ? PLAN : 'not a plan',
    );
    const first = observing('first', {
      observation: {
        intervalMs: INTERVAL,
      },
    });
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        first,
      ],
      {
        observation: {
          planner,
        },
      },
    );
    await round(r);
    await r.runner.add({
      ...first,
      id: 'second',
      event: 'message.created',
    });
    world.records.set('p2', project('p2'));
    await round(r);
    world.records.set('p3', project('p3'));
    await round(r);
    expect(r.delivered.map((delivery) => delivery.input)).toEqual([
      'record.created p2',
      'record.created p3',
    ]);
    expect(r.runner.status('first')[0]).toMatchObject({
      source: 'observation',
      observation: {
        plan: 'ready',
      },
    });
    // Asked for the first trigger, then twice for the second, and not again.
    expect(requests).toHaveLength(3);
    await r.close();
  });

  test('a complete listing that fails part way keeps every record it knew, however many', async () => {
    const records = new Map<string, Project>();
    for (let i = 0; i < 1e4 + 2; i++) {
      records.set(`p${i}`, project(`p${i}`));
    }
    let failing = false;
    const provider = createInMemoryConnection({
      operations: {
        list_projects: {
          description: 'List projects: two, then the rest.',
          effects: false,
          run: (args) => {
            const all = [
              ...records.values(),
            ];
            if (ArgsSchema.parse(args).cursor === undefined) {
              return {
                projects: all.slice(0, 2),
                next: 'rest',
              };
            }
            if (failing) {
              throw new Error('the rest is unavailable');
            }
            return {
              projects: all.slice(2),
            };
          },
        },
      },
    });
    const [collection] = PLAN.collections;
    assert(collection);
    const r = await rig(
      {
        projects: provider,
      },
      [
        observing('watch', {
          observation: {
            intervalMs: INTERVAL,
            plans: {
              projects: {
                version: 1,
                collections: [
                  {
                    ...collection,
                    pagination: {
                      kind: 'cursor',
                      argument: 'cursor',
                      next: 'next',
                    },
                  },
                ],
              },
            },
          },
        }),
      ],
    );
    await round(r);
    failing = true;
    expect((await round(r)).ran[0]?.outcome).toBe('failed');
    failing = false;
    expect((await round(r)).ran[0]).toMatchObject({
      outcome: 'checked',
      events: 0,
    });
    expect(r.delivered).toHaveLength(0);
    await r.close();
  });

  test('a round in hand is started over when the plan it was reading by is replaced', async () => {
    const world = projectsWorld();
    world.records.set('p1', project('p1'));
    const [collection] = PLAN.collections;
    assert(collection);
    const storage = makeStorage();
    const clock = {
      now: 1e9,
    };
    const planWith = (ignore: string[]): ObservationPlan => ({
      version: 1,
      collections: [
        {
          ...collection,
          ignore,
        },
        {
          ...collection,
          name: 'again',
        },
      ],
    });
    const watching = (plan: ObservationPlan): ConnectionTrigger =>
      observing('watch', {
        observation: {
          intervalMs: INTERVAL,
          plans: {
            projects: plan,
          },
        },
      });
    const a = await rig(
      {
        projects: world.provider,
      },
      [
        watching(planWith([])),
      ],
      {
        storage,
        clock,
      },
    );
    // One call: the first collection is read, the second is left for the next run.
    expect(
      (
        await a.runner.runDue({
          maxCalls: 1,
        })
      ).ran[0]?.outcome,
    ).toBe('partial');
    await a.close();
    const before = world.calls('list_projects');
    const b = await rig(
      {
        projects: world.provider,
      },
      [
        watching(
          planWith([
            'viewedAt',
          ]),
        ),
      ],
      {
        storage,
        clock,
      },
    );
    expect((await b.runner.runDue()).ran[0]?.outcome).toBe('baseline');
    // Both collections, not only the one the old round had left.
    expect(world.calls('list_projects') - before).toBe(2);
    await b.close();
  });

  test('a first reading that fails part way reports nothing twice to a trigger that hears the baseline', async () => {
    const records = new Map<string, Project>([
      [
        'p1',
        project('p1'),
      ],
      [
        'p2',
        project('p2'),
      ],
    ]);
    let failing = true;
    const provider = createInMemoryConnection({
      operations: {
        list_projects: {
          description: 'List projects, one at a time.',
          effects: false,
          run: (args) => {
            const at = Number(ArgsSchema.parse(args).cursor ?? 0);
            if (at > 0 && failing) {
              throw new Error('the next page is unavailable');
            }
            const all = [
              ...records.values(),
            ];
            return {
              projects: all.slice(at, at + 1),
              ...(at + 1 < all.length
                ? {
                    next: String(at + 1),
                  }
                : {}),
            };
          },
        },
      },
    });
    const [collection] = PLAN.collections;
    assert(collection);
    const r = await rig(
      {
        projects: provider,
      },
      [
        observing('watch', {
          observation: {
            intervalMs: INTERVAL,
            baseline: 'emit',
            plans: {
              projects: {
                version: 1,
                collections: [
                  {
                    ...collection,
                    pagination: {
                      kind: 'cursor',
                      argument: 'cursor',
                      next: 'next',
                    },
                  },
                ],
              },
            },
          },
        }),
      ],
    );
    await round(r);
    failing = false;
    await round(r);
    expect(r.delivered.map((delivery) => delivery.input).sort()).toEqual([
      'record.created p1',
      'record.created p2',
    ]);
    await r.close();
  });

  test('a record deleted from a large collection and made again is new each time', async () => {
    const world = projectsWorld();
    for (let i = 0; i < 1e4; i++) {
      world.records.set(`r${i}`, project(`r${i}`));
    }
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        observing('watch'),
      ],
    );
    await round(r);
    for (let i = 0; i < 3; i++) {
      world.records.set('x', project('x'));
      await round(r);
      world.records.delete('x');
      await round(r);
    }
    expect(r.delivered.map((delivery) => delivery.input)).toEqual([
      'record.created x',
      'record.deleted x',
      'record.created x',
      'record.deleted x',
      'record.created x',
      'record.deleted x',
    ]);
    await r.close();
  });

  test('a trigger that cannot take a change does not hold the others up, in a host that is a new process on every wake', async () => {
    const world = projectsWorld();
    world.records.set('p1', project('p1'));
    const storage = makeStorage();
    const clock = {
      now: 1e9,
    };
    const triggers = (): ConnectionTrigger[] => [
      observing('good'),
      observing('bad', {
        filter: (event) => {
          const { id } = z
            .object({
              id: z.string(),
            })
            .parse(event.payload);
          if (id === 'p2') {
            throw new Error('poison');
          }
          return true;
        },
      }),
    ];
    const heard: TriggerDelivery[] = [];
    for (let wake = 0; wake < 3; wake++) {
      const r = await rig(
        {
          projects: world.provider,
        },
        triggers(),
        {
          storage,
          clock,
        },
      );
      await round(r);
      heard.push(...r.delivered);
      await r.close();
      if (wake === 0) {
        world.records.set('p2', project('p2'));
        world.records.set('p3', project('p3'));
      }
    }
    const heardBy = (trigger: string): string[] =>
      heard
        .filter((delivery) => delivery.trigger === trigger)
        .map((delivery) => delivery.input)
        .sort();
    // Each change once, however often the other trigger makes the round find them again.
    expect(heardBy('good')).toEqual([
      'record.created p2',
      'record.created p3',
    ]);
  });

  test('a connection is not read for triggers no plan of it could ever answer', async () => {
    const world = projectsWorld();
    world.records.set('p1', project('p1'));
    const { requests, planner } = fakePlanner(() => PLAN);
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        {
          id: 'chat',
          connection: '*',
          event: 'chat.message.created',
          input: 'event.type',
        },
        {
          id: 'tasks',
          connection: '*',
          event: 'task.created',
          input: 'event.type',
        },
      ],
      {
        observation: {
          planner,
          intervalMs: INTERVAL,
        },
      },
    );
    await round(r);
    await round(r);
    await round(r);
    // Asked once, for the trigger a collection could be named after; nothing is listed for either.
    expect(requests).toHaveLength(1);
    expect(requests[0]?.events).toEqual([
      'task.created',
    ]);
    expect(world.calls('list_projects')).toBe(0);
    expect(r.runner.status('chat')).toEqual([]);
    expect(r.runner.status('tasks')[0]).toMatchObject({
      source: 'none',
    });
    await r.close();
  });

  test('a record whose change one trigger could not take is not reported gone to the others, and a later change back still reaches them', async () => {
    const world = projectsWorld();
    world.records.set('p1', project('p1'));
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        observing('good'),
        observing('bad', {
          filter: (event) => {
            if (event.type === 'record.updated') {
              throw new Error('poison');
            }
            return true;
          },
        }),
      ],
    );
    await round(r);
    world.records.set('p1', project('p1', 'Renamed'));
    await round(r);
    world.records.set('p1', project('p1'));
    await round(r);
    await round(r);
    expect(
      r.delivered
        .filter((delivery) => delivery.trigger === 'good')
        .map((delivery) => delivery.input),
    ).toEqual([
      'record.updated p1',
      'record.updated p1',
    ]);
    await r.close();
  });

  test('a change a trigger could not take is given up on after a few rounds, across processes', async () => {
    const world = projectsWorld();
    world.records.set('p1', project('p1'));
    const storage = makeStorage();
    const clock = {
      now: 1e9,
    };
    const triggers = (): ConnectionTrigger[] => [
      observing('bad', {
        filter: () => {
          throw new Error('poison');
        },
      }),
    ];
    const outcomes: string[] = [];
    for (let wake = 0; wake < 9; wake++) {
      const r = await rig(
        {
          projects: world.provider,
        },
        triggers(),
        {
          storage,
          clock,
        },
      );
      const result = await round(r);
      outcomes.push(result.ran[0]?.outcome ?? 'none');
      await r.close();
      if (wake === 0) {
        world.records.set('p2', project('p2'));
      }
    }
    // The baseline, then rounds that fail while the change is owed, then clean ones.
    expect(outcomes[0]).toBe('baseline');
    expect(outcomes[1]).toBe('failed');
    expect(outcomes.at(-1)).toBe('checked');
    expect(await storage.list('noetic/connections/triggers/bad/owed/')).toEqual([]);
  });

  test('a storage read that fails once does not stop the observation for good', async () => {
    const world = projectsWorld();
    world.records.set('p1', project('p1'));
    const inner = makeStorage();
    let failures = 1;
    const storage: ReturnType<typeof makeStorage> = {
      ...inner,
      get: async (key) => {
        if (key.includes('/observations/') && failures > 0) {
          failures -= 1;
          throw new Error('the store blinked');
        }
        return inner.get(key);
      },
    };
    const runtime = createConnectionRuntime({
      connections: {
        projects: world.provider,
      },
      storage,
      artifacts: createInMemoryArtifactStore(),
    });
    await runtime.start();
    const runner = new TriggerRunner({
      runtime,
      storage,
      triggers: [
        observing('watch'),
      ],
      deliver: async () => undefined,
      onError: () => undefined,
      observation: {
        schedule: 'manual',
      },
    });
    let error: unknown;
    try {
      await runner.start();
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Error);
    await runner.start();
    expect((await runner.runDue()).ran[0]?.outcome).toBe('baseline');
    await runner.close();
    await runtime.close();
  });

  test('removing the last trigger while its connection is down still drops the snapshot', async () => {
    const world = projectsWorld();
    world.records.set('p1', project('p1'));
    let down = false;
    const flaky: ConnectionProvider = {
      connect: async (options) => {
        if (down) {
          throw new Error('down');
        }
        return world.provider.connect(options);
      },
    };
    const r = await rig(
      {
        projects: flaky,
      },
      [
        observing('watch'),
      ],
    );
    await round(r);
    down = true;
    world.provider.connection.drop('gone');
    await until(() => r.runner.status('watch').length === 0);
    expect(await r.runner.remove('watch')).toBe(true);
    world.records.set('p2', project('p2'));
    down = false;
    await until(() => r.runtime.current('projects') !== undefined, 3e3);
    await r.runner.add(observing('again'));
    expect((await round(r)).ran[0]?.outcome).toBe('baseline');
    expect(r.delivered).toEqual([]);
    await r.close();
  });

  test('a collection a plan dropped and took back starts a new era, so its changes are new', async () => {
    const world = projectsWorld();
    world.records.set('p1', project('p1'));
    const [collection] = PLAN.collections;
    assert(collection);
    const thing = {
      name: 'thing',
      list: {
        op: 'list_projects',
      },
      items: 'projects',
      id: 'id',
      watch: [
        'id',
      ],
    };
    const both: ObservationPlan = {
      version: 1,
      collections: [
        collection,
        thing,
      ],
    };
    const one: ObservationPlan = {
      version: 1,
      collections: [
        thing,
      ],
    };
    const supplier = (id: string, plan: ObservationPlan): ConnectionTrigger => ({
      id,
      connection: 'projects',
      event: 'thing.deleted',
      input: '"s"',
      observation: {
        intervalMs: INTERVAL,
        plans: {
          projects: plan,
        },
      },
    });
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        {
          id: 'keeper',
          connection: 'projects',
          event: 'project.*',
          input: 'event.type & " " & event.id',
          observation: {
            intervalMs: INTERVAL,
          },
        },
        supplier('s1', both),
      ],
    );
    const close = (): Project => ({
      ...project('p1'),
      status: 'closed',
    });
    await round(r);
    world.records.set('p1', close());
    await round(r);
    await r.runner.remove('s1');
    await r.runner.add(supplier('s2', one));
    await round(r);
    world.records.set('p1', project('p1'));
    await r.runner.remove('s2');
    await r.runner.add(supplier('s3', both));
    await round(r);
    world.records.set('p1', close());
    await round(r);
    expect(r.delivered.filter((delivery) => delivery.trigger === 'keeper')).toHaveLength(2);
    await r.close();
  });
});

describe('a trigger that names its connection and event', () => {
  const deploys = (): ConnectionProvider =>
    defineSource({
      events: {
        'deploy.failed': z.object({
          service: z.string(),
        }),
      },
    });

  async function startWith(trigger: ConnectionTrigger): Promise<unknown> {
    const storage = makeStorage();
    const runtime = createConnectionRuntime({
      connections: {
        deploys: deploys(),
      },
      storage,
      artifacts: createInMemoryArtifactStore(),
    });
    await runtime.start();
    const runner = new TriggerRunner({
      runtime,
      storage,
      triggers: [
        trigger,
      ],
      deliver: async () => undefined,
      onError: () => undefined,
      observation: {
        schedule: 'manual',
      },
    });
    let error: unknown;
    try {
      await runner.start();
    } catch (e) {
      error = e;
    }
    const status = runner.status();
    await runner.close();
    await runtime.close();
    return error ?? status;
  }

  test('still fails at start for an event the connection lacks, even one that reads like a change', async () => {
    const outcome = await startWith({
      id: 'x',
      connection: 'deploys',
      event: 'deploy.created',
      input: () => '',
    });
    expect(isConnectionUnsatisfiedError(outcome)).toBe(true);
  });

  test('is observed when it asks for record changes, or says how to observe', async () => {
    expect(
      await startWith({
        id: 'x',
        connection: 'deploys',
        event: 'record.created',
        input: () => '',
      }),
    ).toMatchObject([
      {
        connection: 'deploys',
      },
    ]);
    expect(
      await startWith({
        id: 'x',
        connection: 'deploys',
        event: 'deploy.created',
        input: () => '',
        observation: {},
      }),
    ).toMatchObject([
      {
        connection: 'deploys',
      },
    ]);
  });
});

describe('what a fifth look found', () => {
  test('changes a trigger is owed reach it in the order they happened', async () => {
    const world = projectsWorld();
    world.records.set('p1', project('p1'));
    let isFailing = false;
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        observing('t', {
          filter: () => {
            if (isFailing) {
              throw new Error('poison');
            }
            return true;
          },
        }),
      ],
    );
    try {
      await round(r);
      isFailing = true;
      world.records.set('p1', project('p1', 'Renamed'));
      await round(r);
      world.records.delete('p1');
      await round(r);
      isFailing = false;
      await round(r);
      expect(r.delivered.map((d) => d.event.type)).toEqual([
        'record.updated',
        'record.deleted',
      ]);
    } finally {
      await r.close();
    }
  });

  test('an empty page that names a next page is not the end of the listing', async () => {
    const hidden = new Set<string>();
    const slots = [
      [
        'a',
      ],
      [
        'm',
      ],
      [
        'b',
      ],
    ];
    const provider = createInMemoryConnection({
      operations: {
        list: {
          description: 'list',
          effects: false,
          run: (args) => {
            const at = Number(ArgsSchema.parse(args).cursor ?? '0');
            return {
              items: (slots[at] ?? [])
                .filter((id) => !hidden.has(id))
                .map((id) => ({
                  id,
                })),
              ...(at + 1 < slots.length
                ? {
                    next: String(at + 1),
                  }
                : {}),
            };
          },
        },
      },
    });
    const plan: ObservationPlan = {
      version: 1,
      collections: [
        {
          name: 'thing',
          list: {
            op: 'list',
          },
          items: 'items',
          id: 'id',
          complete: true,
          pagination: {
            kind: 'cursor',
            argument: 'cursor',
            next: 'next',
          },
        },
      ],
    };
    const r = await rig(
      {
        things: provider,
      },
      [
        {
          id: 't',
          connection: 'things',
          event: 'record.*',
          input: 'event.type & " " & event.payload.id',
          observation: {
            intervalMs: INTERVAL,
            plans: {
              things: plan,
            },
          },
        },
      ],
    );
    try {
      await round(r);
      hidden.add('m');
      await round(r);
      expect(r.delivered.map((d) => d.input)).toEqual([
        'record.deleted m',
      ]);
    } finally {
      await r.close();
    }
  });

  test('a trigger whose observation is not well formed is refused when added', async () => {
    const world = projectsWorld();
    const storage = makeStorage();
    const r = await rig(
      {
        projects: world.provider,
      },
      [],
      {
        storage,
      },
    );
    try {
      const [collection] = PLAN.collections;
      assert(collection !== undefined);
      const adding = r.runner.add(
        observing('bad', {
          observation: {
            intervalMs: INTERVAL,
            plans: {
              projects: {
                version: 1,
                collections: [
                  {
                    ...collection,
                    name: 'Project',
                  },
                ],
              },
            },
          },
        }),
      );
      const error = await adding.then(
        () => undefined,
        (e: unknown) => e,
      );
      assert(isNoeticConfigError(error));
      expect(error.code).toBe('CONNECTION_INVALID');
      expect(error.message).toContain('plans.projects.collections.0.name');
      expect(r.runner.list()).toEqual([]);
    } finally {
      await r.close();
    }
  });

  test('a stored trigger that can no longer be read is said to be, not dropped in silence', async () => {
    const world = projectsWorld();
    const storage = makeStorage();
    await storage.set('noetic/connections/triggers-added/old', {
      id: 'old',
      connection: 'projects',
      event: 'record.*',
      input: '"x"',
      observation: {
        intervalMs: -1,
      },
    });
    const r = await rig(
      {
        projects: world.provider,
      },
      [],
      {
        storage,
      },
    );
    try {
      expect(r.runner.list()).toEqual([]);
      expect(r.errors.map(String).join('\n')).toContain("'old'");
    } finally {
      await r.close();
    }
  });

  test('the snapshot goes with the last observing trigger though another hears the connection natively', async () => {
    const records = new Map<string, Project>();
    const provider = createInMemoryConnection({
      operations: {
        list_projects: {
          description: 'List',
          effects: false,
          run: () => ({
            projects: [
              ...records.values(),
            ],
          }),
        },
      },
      events: {
        ping: {
          description: 'ping',
          payloadSchema: {
            type: 'object',
          },
        },
      },
    });
    records.set('p1', project('p1'));
    const r = await rig(
      {
        projects: provider,
      },
      [
        observing('a'),
        {
          id: 'b',
          connection: 'projects',
          event: '*',
          input: '"x"',
        },
      ],
    );
    try {
      await round(r);
      await r.runner.remove('a');
      records.set('p2', project('p2'));
      await r.runner.add(observing('a2'));
      await round(r);
      expect(r.delivered).toEqual([]);
      records.set('p3', project('p3'));
      await round(r);
      expect(r.delivered.map((d) => `${d.trigger} ${d.input}`)).toEqual([
        'a2 record.created p3',
      ]);
    } finally {
      await r.close();
    }
  });

  test('a planner that cannot better a plan left in use is asked once, not at every reading', async () => {
    const world = projectsWorld();
    world.records.set('p1', project('p1'));
    const p = fakePlanner(() => 'nope');
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        observing('s'),
        {
          id: 'w',
          connection: '*',
          event: 'record.*',
          input: 'event.type & " " & event.payload.id',
          observation: {
            intervalMs: INTERVAL,
          },
        },
      ],
      {
        observation: {
          planner: p.planner,
        },
      },
    );
    try {
      await round(r);
      await r.runner.remove('s');
      await round(r);
      const asked = p.requests.length;
      world.records.set('p2', project('p2'));
      await round(r);
      await round(r);
      expect(p.requests.length).toBe(asked);
      expect(r.delivered.filter((d) => d.trigger === 'w').map((d) => d.input)).toEqual([
        'record.created p2',
      ]);
    } finally {
      await r.close();
    }
  });
});

describe('what a sixth look found', () => {
  test('a trigger that came to hear the connection natively does not keep the snapshot', async () => {
    const records = new Map<string, Project>();
    const provider = createInMemoryConnection({
      operations: {
        list_projects: {
          description: 'List',
          effects: false,
          run: () => ({
            projects: [
              ...records.values(),
            ],
          }),
        },
      },
    });
    records.set('p1', project('p1'));
    const r = await rig(
      {
        projects: provider,
      },
      [
        observing('a'),
        {
          id: 'b',
          connection: 'projects',
          event: '*',
          input: '"x"',
        },
      ],
    );
    try {
      await round(r);
      provider.connection.updateManifest({
        events: {
          ping: {
            name: 'ping',
            replay: 'none',
            description: 'ping',
            payloadSchema: {
              type: 'object',
            },
          },
        },
      });
      await until(() => r.runner.status('b').some((status) => status.source === 'events'));
      await r.runner.remove('a');
      records.set('p2', project('p2'));
      await r.runner.add(observing('a2'));
      await round(r);
      expect(r.delivered).toEqual([]);
    } finally {
      await r.close();
    }
  });

  test('a trigger that cannot be fitted to the observation does not keep the snapshot', async () => {
    const world = projectsWorld();
    world.records.set('p1', project('p1'));
    const r = await rig(
      {
        projects: world.provider,
      },
      [
        observing('a'),
        {
          id: 'm',
          connection: '*',
          event: 'record.*',
          input: 'event.payload.nope',
          observation: {
            intervalMs: INTERVAL,
          },
        },
      ],
    );
    try {
      await round(r);
      await r.runner.remove('a');
      world.records.set('p2', project('p2'));
      await r.runner.add(observing('a2'));
      await round(r);
      expect(r.delivered).toEqual([]);
    } finally {
      await r.close();
    }
  });

  test('a listing that names a next page for ever is read to its last page allowed, and says nothing is gone', async () => {
    const ids = [
      'a',
      'b',
      'c',
    ];
    let calls = 0;
    const provider = createInMemoryConnection({
      operations: {
        list: {
          description: 'list',
          effects: false,
          run: (args) => {
            calls += 1;
            const at = Number(ArgsSchema.parse(args).cursor ?? '0');
            return {
              items: ids.slice(at, at + 2).map((id) => ({
                id,
              })),
              next: String(at + 2),
            };
          },
        },
      },
    });
    const r = await rig(
      {
        things: provider,
      },
      [
        {
          id: 't',
          connection: 'things',
          event: 'record.*',
          input: 'event.type & " " & event.payload.id',
          observation: {
            intervalMs: INTERVAL,
            plans: {
              things: {
                version: 1,
                collections: [
                  {
                    name: 'thing',
                    list: {
                      op: 'list',
                    },
                    items: 'items',
                    id: 'id',
                    complete: true,
                    pagination: {
                      kind: 'cursor',
                      argument: 'cursor',
                      next: 'next',
                      maxPages: 4,
                    },
                  },
                ],
              },
            },
          },
        },
      ],
    );
    try {
      await round(r);
      // Two pages of records, then empty ones up to `maxPages`.
      expect(calls).toBe(4);
      ids.pop();
      ids.push('d');
      await round(r);
      expect(calls).toBe(8);
      expect(r.delivered.map((d) => d.input)).toEqual([
        'record.created d',
      ]);
    } finally {
      await r.close();
    }
  });

  test('records that follow a run of empty pages are read', async () => {
    let pages: string[][] = [
      [
        'a',
      ],
      [],
      [],
      [],
      [
        'z',
      ],
    ];
    const provider = createInMemoryConnection({
      operations: {
        list: {
          description: 'list',
          effects: false,
          run: (args) => {
            const at = Number(ArgsSchema.parse(args).cursor ?? '0');
            return {
              items: (pages[at] ?? []).map((id) => ({
                id,
              })),
              ...(at + 1 < pages.length
                ? {
                    next: String(at + 1),
                  }
                : {}),
            };
          },
        },
      },
    });
    const r = await rig(
      {
        things: provider,
      },
      [
        {
          id: 't',
          connection: 'things',
          event: 'record.*',
          input: 'event.type & " " & event.payload.id',
          observation: {
            intervalMs: INTERVAL,
            plans: {
              things: {
                version: 1,
                collections: [
                  {
                    name: 'thing',
                    list: {
                      op: 'list',
                    },
                    items: 'items',
                    id: 'id',
                    complete: true,
                    pagination: {
                      kind: 'cursor',
                      argument: 'cursor',
                      next: 'next',
                    },
                  },
                ],
              },
            },
          },
        },
      ],
    );
    try {
      await round(r);
      pages = [
        [
          'a',
        ],
        [],
        [],
        [],
        [
          'y',
        ],
      ];
      await round(r);
      expect(r.delivered.map((d) => d.input).sort()).toEqual([
        'record.created y',
        'record.deleted z',
      ]);
    } finally {
      await r.close();
    }
  });

  test('a trigger removed before the runner starts leaves the snapshot to the one that still observes', async () => {
    const world = projectsWorld();
    world.records.set('p1', project('p1'));
    const storage = makeStorage();
    const both = [
      observing('a'),
      observing('b'),
    ];
    const first = await rig(
      {
        projects: world.provider,
      },
      both,
      {
        storage,
      },
    );
    await round(first);
    await first.close();
    world.records.set('p2', project('p2'));
    // Nothing has been bound yet: what still observes is found by looking, not from the last sync.
    const r = await rig(
      {
        projects: world.provider,
      },
      both,
      {
        storage,
        isIdle: true,
        clock: first.clock,
      },
    );
    try {
      expect(await r.runner.remove('a')).toBe(true);
      await r.runner.start();
      await round(r);
      expect(r.delivered.map((d) => `${d.trigger} ${d.input}`)).toEqual([
        'b record.created p2',
      ]);
    } finally {
      await r.close();
    }
  });

  test('a trigger whose observation is not well formed is refused at construction', () => {
    let error: unknown;
    try {
      // What the harness runs over `triggerTurnOn` when it is built.
      validateTriggers(
        [
          observing('bad', {
            observation: {
              intervalMs: 0,
            },
          }),
        ],
        [
          'projects',
        ],
      );
    } catch (e) {
      error = e;
    }
    assert(isNoeticConfigError(error));
    expect(error.code).toBe('CONNECTION_INVALID');
  });
});

describe('through the harness', () => {
  test('triggerTurnOn starts a turn from a connection with no events; the model is asked once for the plan', async () => {
    const world = projectsWorld();
    let turns = 0;
    let modelCalls = 0;
    const clock = {
      now: Date.now(),
    };
    const harness = new AgentHarness({
      name: 'proactive',
      params: {},
      agentGraph: runCode({
        id: 'react',
        execute: async () => {
          turns++;
          return 'done';
        },
      }),
      environment: {
        storage: {
          adapter: createInMemoryStorage(),
        },
      },
      connections: {
        projects: world.provider,
      },
      triggerTurnOn: [
        {
          id: 'proactive',
          connection: '*',
          event: '*',
          input: 'event',
          observation: {
            intervalMs: INTERVAL,
          },
        },
      ],
      triggerObservation: {
        schedule: 'manual',
        planner: {
          model: 'test/planner',
        },
      },
      now: () => clock.now,
      _testCallModel: async (request) => {
        modelCalls++;
        expect(request.model).toBe('test/planner');
        return makeLLMResponse(JSON.stringify(PLAN));
      },
    });
    try {
      await harness.start();
      const baseline = await harness.runDueObservations();
      expect(baseline.ran).toMatchObject([
        {
          connection: 'projects',
          outcome: 'baseline',
        },
      ]);
      expect(await harness.getNextWakeTime()).toBe(clock.now + INTERVAL);
      world.records.set('p1', project('p1'));
      clock.now += INTERVAL;
      const checked = await harness.runDueObservations();
      await harness.waitForIdle();
      expect(checked.ran).toMatchObject([
        {
          outcome: 'checked',
          events: 1,
        },
      ]);
      expect(turns).toBe(1);
      expect(modelCalls).toBe(1);
      expect(harness.getTriggerStatus('proactive')).toMatchObject([
        {
          trigger: 'proactive',
          connection: 'projects',
          source: 'observation',
        },
      ]);
      expect(await harness.getTriggerOutcomes('proactive')).toMatchObject([
        {
          status: 'delivered',
          connection: 'projects',
        },
      ]);
      // A trigger added as data is kept, observation fields and all.
      await harness.addTrigger({
        id: 'closed',
        connection: 'projects',
        event: 'project.updated',
        filter: 'event.payload.record.status = "closed"',
        input: '"Closed: " & event.payload.record.name',
        observation: {
          intervalMs: INTERVAL,
        },
      });
      expect(harness.listTriggers().find((t) => t.id === 'closed')?.observation).toEqual({
        intervalMs: INTERVAL,
      });
      expect(await harness.removeTrigger('closed')).toBe(true);
    } finally {
      await harness.close();
    }
  });
});
