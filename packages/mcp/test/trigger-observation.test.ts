/**
 * The acceptance test of spec 35 § Observed connections: an MCP server the
 * harness has never seen, with ordinary read tools and no events, starts a
 * turn when a record is created or changed. Nothing here is written for this
 * server: the trigger is `{ connection: '*', event: '*' }`, and the plan comes
 * from the planner, which sees only the server's own tool list.
 */

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import { AgentHarness, createInMemoryStorage, runCode } from '@noetic-tools/core';
import type { ObservationPlan, ObservationPlanRequest } from '@noetic-tools/types';
import { CONNECTION_EVENT_ITEM_TYPE } from '@noetic-tools/types';
import { z } from 'zod';
import { structured, TestServer, waitFor } from './_helpers';

//#region Fixtures

interface Project {
  id: string;
  name: string;
  status: string;
}

const READ_ONLY = {
  readOnlyHint: true,
};

/** A project tracker: `list_projects` and `get_project`, and nothing else. */
function tracker(): {
  readonly fixture: TestServer;
  readonly projects: Map<string, Project>;
} {
  const projects = new Map<string, Project>();
  const fixture = new TestServer({
    tools: [
      {
        name: 'list_projects',
        description: 'List every project in the workspace.',
        annotations: READ_ONLY,
        handler: () =>
          structured({
            projects: [
              ...projects.values(),
            ],
          }),
      },
      {
        name: 'get_project',
        description: 'Get one project by id.',
        inputSchema: {
          type: 'object',
          properties: {
            id: {
              type: 'string',
            },
          },
          required: [
            'id',
          ],
        },
        annotations: READ_ONLY,
        handler: (args) =>
          structured({
            ...projects.get(String(args.id)),
          }),
      },
    ],
  });
  return {
    fixture,
    projects,
  };
}

/**
 * Stands in for the model: asked once, it writes a plan from the operations it
 * is shown. What it returns is checked and run by the harness, as a model's is.
 */
function planner(): {
  readonly requests: ObservationPlanRequest[];
  readonly plan: (request: ObservationPlanRequest) => Promise<ObservationPlan>;
} {
  const requests: ObservationPlanRequest[] = [];
  return {
    requests,
    plan: async (request) => {
      requests.push(request);
      const list = request.operations.find((op) => op.name.startsWith('list_'));
      const get = request.operations.find((op) => op.name.startsWith('get_'));
      return {
        version: 1,
        collections: list
          ? [
              {
                name: 'project',
                list: {
                  op: list.name,
                },
                items: 'projects',
                id: 'id',
                complete: true,
                ...(get
                  ? {
                      detail: {
                        op: get.name,
                        idArgument: 'id',
                      },
                    }
                  : {}),
              },
            ]
          : [],
      };
    },
  };
}

const TurnEventSchema = z.object({
  type: z.string(),
  connection: z.string(),
  payload: z.object({
    collection: z.string(),
    id: z.string(),
    record: z
      .object({
        name: z.string(),
      })
      .optional(),
  }),
});

const TurnItemSchema = z.object({
  type: z.literal(CONNECTION_EVENT_ITEM_TYPE),
  event: TurnEventSchema,
});

function harnessFor(
  fixture: TestServer,
  plan: (request: ObservationPlanRequest) => Promise<ObservationPlan>,
  options: {
    schedule: 'manual' | 'timer';
    intervalMs: number;
    now?: () => number;
  },
): {
  readonly harness: AgentHarness;
  readonly turns: z.infer<typeof TurnEventSchema>[];
} {
  const turns: z.infer<typeof TurnEventSchema>[] = [];
  const harness = new AgentHarness({
    name: 'proactive',
    params: {},
    agentGraph: runCode({
      id: 'react',
      execute: async (_input, ctx) => {
        // The event that started this turn rides on it as an item, after those of earlier turns.
        const events = ctx.itemLog.items.flatMap((item) => {
          const parsed = TurnItemSchema.safeParse(item);
          return parsed.success
            ? [
                parsed.data.event,
              ]
            : [];
        });
        const event = events.at(-1);
        assert(event);
        turns.push(event);
        return 'seen';
      },
    }),
    environment: {
      storage: {
        adapter: createInMemoryStorage(),
      },
    },
    connections: {
      tracker: fixture.provider(),
    },
    triggerTurnOn: [
      {
        id: 'proactive',
        connection: '*',
        event: '*',
        input: 'event',
        observation: {
          intervalMs: options.intervalMs,
        },
      },
    ],
    triggerObservation: {
      schedule: options.schedule,
      planner: plan,
    },
    ...(options.now
      ? {
          now: options.now,
        }
      : {}),
  });
  return {
    harness,
    turns,
  };
}

//#endregion

describe('triggerTurnOn over an MCP server with read tools and no events', () => {
  it('starts a turn when a record is created or changed, woken a step at a time', async () => {
    const { fixture, projects } = tracker();
    projects.set('p1', {
      id: 'p1',
      name: 'Existing',
      status: 'open',
    });
    const { requests, plan } = planner();
    let now = Date.now();
    const { harness, turns } = harnessFor(fixture, plan, {
      schedule: 'manual',
      intervalMs: 3e5,
      now: () => now,
    });
    try {
      await harness.start();
      // First wake: the plan is written and the baseline taken. No turn.
      const first = await harness.runDueObservations();
      await harness.waitForIdle();
      expect(first.ran).toMatchObject([
        {
          connection: 'tracker',
          outcome: 'baseline',
        },
      ]);
      expect(turns).toEqual([]);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.operations.map((op) => op.name).sort()).toEqual([
        'get_project',
        'list_projects',
      ]);
      expect(await harness.getNextWakeTime()).toBe(now + 3e5);

      // A record is created.
      projects.set('p2', {
        id: 'p2',
        name: 'Launch',
        status: 'open',
      });
      now += 3e5;
      await harness.runDueObservations();
      await harness.waitForIdle();
      expect(turns).toMatchObject([
        {
          type: 'record.created',
          connection: 'tracker',
          payload: {
            collection: 'project',
            id: 'p2',
            record: {
              name: 'Launch',
            },
          },
        },
      ]);

      // A record is changed.
      projects.set('p1', {
        id: 'p1',
        name: 'Existing',
        status: 'closed',
      });
      now += 3e5;
      await harness.runDueObservations();
      await harness.waitForIdle();
      expect(turns.map((turn) => `${turn.type} ${turn.payload.id}`)).toEqual([
        'record.created p2',
        'record.updated p1',
      ]);

      // Nothing changed: no turn, and no model call on any poll.
      now += 3e5;
      await harness.runDueObservations();
      await harness.waitForIdle();
      expect(turns).toHaveLength(2);
      expect(requests).toHaveLength(1);
      expect(fixture.calls.map((call) => call.name)).not.toContain('delete_project');
      expect(harness.getTriggerStatus('proactive')).toMatchObject([
        {
          connection: 'tracker',
          source: 'observation',
          observation: {
            plan: 'ready',
            origin: 'generated',
            baselined: true,
          },
        },
      ]);
    } finally {
      await harness.close();
    }
  });

  it('does the same in a long-lived process, on its own timers', async () => {
    const { fixture, projects } = tracker();
    const { requests, plan } = planner();
    const { harness, turns } = harnessFor(fixture, plan, {
      schedule: 'timer',
      intervalMs: 20,
    });
    try {
      await harness.start();
      await waitFor(
        () => harness.getTriggerStatus('proactive')[0]?.observation?.baselined === true,
      );
      projects.set('p1', {
        id: 'p1',
        name: 'Launch',
        status: 'open',
      });
      await waitFor(() => turns.length === 1);
      expect(turns[0]).toMatchObject({
        type: 'record.created',
        payload: {
          id: 'p1',
        },
      });
      expect(requests).toHaveLength(1);
    } finally {
      await harness.close();
    }
  });
});

describe('triggerTurnOn over an MCP server with no profile that lists its own events', () => {
  const NativeItemSchema = z.object({
    type: z.literal(CONNECTION_EVENT_ITEM_TYPE),
    event: z.object({
      type: z.string(),
      connection: z.string(),
      payload: z.unknown(),
    }),
  });

  /** The tracker again, now saying itself when a project is created: `project.created`, by poll. */
  function announcing(): ReturnType<typeof tracker> {
    const { fixture: plain, projects } = tracker();
    return {
      projects,
      fixture: new TestServer({
        tools: plain.options.tools ?? [],
        delivery: [
          'poll',
        ],
        events: [
          {
            name: 'project.created',
            payloadSchema: {
              type: 'object',
            },
          },
        ],
      }),
    };
  }

  function listening(
    fixture: TestServer,
    trigger: {
      connection: string;
      event: string;
    },
  ): {
    readonly harness: AgentHarness;
    readonly turns: z.infer<typeof NativeItemSchema>['event'][];
    readonly requests: ObservationPlanRequest[];
  } {
    const turns: z.infer<typeof NativeItemSchema>['event'][] = [];
    const { requests, plan } = planner();
    const harness = new AgentHarness({
      name: 'proactive',
      params: {},
      agentGraph: runCode({
        id: 'react',
        execute: async (_input, ctx) => {
          const events = ctx.itemLog.items.flatMap((item) => {
            const parsed = NativeItemSchema.safeParse(item);
            return parsed.success
              ? [
                  parsed.data.event,
                ]
              : [];
          });
          const event = events.at(-1);
          assert(event);
          turns.push(event);
          return 'seen';
        },
      }),
      environment: {
        storage: {
          adapter: createInMemoryStorage(),
        },
      },
      connections: {
        tracker: fixture.provider(),
      },
      triggerTurnOn: [
        {
          id: 'proactive',
          ...trigger,
          input: 'event',
        },
      ],
      triggerObservation: {
        schedule: 'manual',
        planner: plan,
      },
    });
    return {
      harness,
      turns,
      requests,
    };
  }

  const created = {
    eventId: 'e1',
    name: 'project.created',
    data: {
      id: 'p9',
    },
    cursor: 'c1',
  };

  it('hears the event the server reports, and does not observe its records', async () => {
    const { fixture, projects } = announcing();
    const { harness, turns, requests } = listening(fixture, {
      connection: '*',
      event: '*',
    });
    try {
      await harness.start();
      expect(harness.getTriggerStatus('proactive')).toMatchObject([
        {
          connection: 'tracker',
          events: [
            'project.created',
          ],
          source: 'events',
        },
      ]);
      projects.set('p9', {
        id: 'p9',
        name: 'Launch',
        status: 'open',
      });
      await fixture.emit(created);
      await waitFor(() => turns.length === 1);
      const ran = await harness.runDueObservations();
      await harness.waitForIdle();
      expect(ran.ran).toEqual([]);
      expect(turns).toEqual([
        {
          type: 'project.created',
          connection: 'tracker',
          payload: {
            id: 'p9',
          },
        },
      ]);
      expect(requests).toEqual([]);
      expect(fixture.calls.map((call) => call.name)).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  it('starts a turn for a trigger that names the event exactly', async () => {
    const { fixture } = announcing();
    const { harness, turns } = listening(fixture, {
      connection: 'tracker',
      event: 'project.created',
    });
    try {
      await harness.start();
      await fixture.emit(created);
      await waitFor(() => turns.length === 1);
      await harness.waitForIdle();
      expect(turns[0]).toMatchObject({
        type: 'project.created',
        payload: {
          id: 'p9',
        },
      });
      expect(await harness.getTriggerOutcomes('proactive')).toMatchObject([
        {
          eventId: 'e1',
          status: 'delivered',
        },
      ]);
    } finally {
      await harness.close();
    }
  });
});
