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
import { isConnectionUnsatisfiedError } from '@noetic-tools/types';
import { z } from 'zod';
import { runCode } from '../../src/builders/step-builders';
import { createInMemoryConnection } from '../../src/connections/in-memory-connection';
import type { ConnectionFrameworkEventRecord } from '../../src/connections/registry';
import { createConnectionRuntime } from '../../src/connections/registry';
import { defineSource } from '../../src/connections/sources';
import type { TriggerDelivery, TriggerRunnerOptions } from '../../src/connections/triggers';
import { TriggerRunner } from '../../src/connections/triggers';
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
  const provider = createInMemoryConnection({
    operations: {
      list_projects: {
        description: 'List every project.',
        effects: false,
        run: (args) => {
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
        run: (args) => ({
          ...records.get(ArgsSchema.parse(args).id ?? ''),
          owner: 'ada',
        }),
      },
      delete_project: {
        description: 'Delete a project.',
        effects: true,
        run: () => ({}),
      },
      touch: {
        description: 'Says nothing about whether it changes anything.',
        run: () => ({
          projects: [
            ...records.values(),
          ],
        }),
      },
    },
  });
  return {
    records,
    provider,
    calls: (op) => provider.connection.calls.filter((call) => call.op === op).length,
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
  await runner.start();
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
