// `dependsOn` in JSON workflows, and what `parseAndRunWorkflow` can and cannot
// park. See specs/26-json-workflow-runtime § inParallel and § Parking.

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/context';
import type { Context, ContextData, WorkflowDocument, WorkflowNode } from '@noetic-tools/types';
import {
  isNoeticConfigError,
  validateWorkflow,
  WorkflowDocumentSchema,
  workflowGraph,
} from '@noetic-tools/types';
import { z } from 'zod';
import { parseAndRunWorkflow } from '../../src/builders/dynamic-workflow';
import { runCode } from '../../src/builders/step-builders';
import { workflow } from '../../src/builders/workflow-step';
import { defineSource } from '../../src/connections/sources';
import { AgentHarness } from '../../src/harness/agent-harness';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { sleep } from '../_helpers';

//#region Fixtures

const compute = (id: string, expr: string, dependsOn?: string[]): WorkflowNode => ({
  kind: 'compute',
  id,
  expr,
  ...(dependsOn && {
    dependsOn,
  }),
});

function tasks(
  paths: WorkflowNode[],
  opts: {
    mode?: 'all' | 'settle';
    merge?: 'last' | 'results';
  } = {},
): WorkflowDocument {
  return {
    version: 1,
    root: {
      kind: 'inParallel',
      id: 'tasks',
      mode: opts.mode ?? 'settle',
      merge: opts.merge ?? 'results',
      paths,
    },
  };
}

function bareHarness(): AgentHarness {
  return new AgentHarness({
    name: 'documents',
    params: {},
  });
}

async function run(document: WorkflowDocument, input: string): Promise<unknown> {
  const harness = bareHarness();
  const output = await parseAndRunWorkflow({
    json: JSON.stringify(document),
    harness,
    ctx: harness.createContext(),
    input,
    tools: [],
  });
  return JSON.parse(String(output));
}

function issuesOf(document: unknown): string[] {
  const parsed = WorkflowDocumentSchema.safeParse(document);
  assert(!parsed.success);
  return parsed.error.issues.map((issue) => issue.message);
}

//#endregion

describe('dependsOn in a document', () => {
  it('gives a node its input and its dependencies, read as JSON', async () => {
    const output = await run(
      tasks([
        compute('d', "{ 'sum': outputs.a.n + outputs.b, 'was': input.n }", [
          'a',
          'b',
        ]),
        compute('a', "{ 'n': n + 1 }"),
        compute('b', 'n * 10'),
      ]),
      '{"n":2}',
    );
    expect(output).toEqual([
      {
        stepId: 'd',
        status: 'fulfilled',
        value: {
          sum: 23,
          was: 2,
        },
      },
      {
        stepId: 'a',
        status: 'fulfilled',
        value: {
          n: 3,
        },
      },
      {
        stepId: 'b',
        status: 'fulfilled',
        value: 20,
      },
    ]);
  });

  it("merge 'results' reports each path as fulfilled, rejected or skipped", async () => {
    const output = await run(
      tasks([
        compute('a', "$error('broke')"),
        compute('c', "'fine'"),
        compute('b', "'never'", [
          'a',
        ]),
        compute('d', 'outputs.c', [
          'c',
        ]),
      ]),
      '{}',
    );
    expect(output).toMatchObject([
      {
        stepId: 'a',
        status: 'rejected',
        error: {
          kind: 'step_failed',
          message: expect.stringContaining('broke'),
        },
      },
      {
        stepId: 'c',
        status: 'fulfilled',
        value: 'fine',
      },
      {
        stepId: 'b',
        status: 'skipped',
        failedDependency: 'a',
      },
      {
        stepId: 'd',
        status: 'fulfilled',
        value: 'fine',
      },
    ]);
  });

  it("merge 'results' in mode all is the array of outputs", async () => {
    const output = await run(
      tasks(
        [
          compute('a', 'n'),
          compute('b', 'outputs.a + 1', [
            'a',
          ]),
        ],
        {
          mode: 'all',
        },
      ),
      '{"n":1}',
    );
    expect(output).toEqual([
      1,
      2,
    ]);
  });

  it('uses the ids the document wrote inside each and subflow, whose node ids are suffixed', async () => {
    const inner = tasks([
      compute('a', 'n * 2'),
      compute('b', 'outputs.a + 1', [
        'a',
      ]),
    ]).root;
    const output = await run(
      {
        version: 1,
        root: {
          kind: 'inParallel',
          id: 'each-item',
          mode: 'all',
          merge: 'results',
          each: {
            kind: 'subflow',
            id: 'one',
            document: {
              version: 1,
              root: inner,
            },
          },
        },
      },
      '[{"n":1},{"n":5}]',
    );
    expect(output).toEqual(
      [
        [
          2,
          3,
        ],
        [
          10,
          11,
        ],
      ].map(([a, b]) => [
        {
          stepId: 'a',
          status: 'fulfilled',
          value: a,
        },
        {
          stepId: 'b',
          status: 'fulfilled',
          value: b,
        },
      ]),
    );
  });
});

describe('validation', () => {
  it.each([
    [
      'a cycle',
      [
        compute('a', '1', [
          'b',
        ]),
        compute('b', '1', [
          'a',
        ]),
      ],
      'Path dependencies form a cycle: a -> b -> a.',
    ],
    [
      'a self-edge',
      [
        compute('a', '1', [
          'a',
        ]),
      ],
      "Path 'a' depends on itself.",
    ],
    [
      'an unknown id',
      [
        compute('a', '1', [
          'z',
        ]),
      ],
      "Path 'a' depends on 'z', which is not a path of this inParallel. Paths: a.",
    ],
    [
      'a duplicate id',
      [
        compute('a', '1'),
        compute('a', '1', []),
      ],
      "Two paths have the id 'a'. Path ids must be unique when a path has dependencies.",
    ],
  ] satisfies [
    string,
    WorkflowNode[],
    string,
  ][])('rejects %s', (_name, paths, message) => {
    expect(issuesOf(tasks(paths))).toEqual([
      message,
    ]);
  });

  it('surfaces the problem as WORKFLOW_VALIDATION_FAILED', async () => {
    const error = await run(
      tasks([
        compute('a', '1', [
          'a',
        ]),
      ]),
      '',
    ).catch((e: unknown) => e);
    assert(isNoeticConfigError(error));
    expect(error.code).toBe('WORKFLOW_VALIDATION_FAILED');
    expect(error.message).toContain("Path 'a' depends on itself.");
  });

  it.each([
    [
      'the root',
      compute('a', '1', []),
    ],
    [
      'a sequence step',
      {
        kind: 'sequence',
        id: 's',
        steps: [
          compute('a', '1'),
          compute('b', '1', [
            'a',
          ]),
        ],
      },
    ],
    [
      'a race',
      {
        kind: 'inParallel',
        id: 'r',
        mode: 'race',
        paths: [
          compute('a', '1'),
          compute('b', '1', [
            'a',
          ]),
        ],
      },
    ],
    [
      'an each template',
      {
        kind: 'inParallel',
        id: 'e',
        mode: 'all',
        each: compute('a', '1', []),
      },
    ],
  ] satisfies [
    string,
    WorkflowNode,
  ][])('rejects dependsOn on %s', (_name, root) => {
    expect(
      issuesOf({
        version: 1,
        root,
      }).join(),
    ).toContain("'dependsOn' only goes on a node in the 'paths'");
  });

  it('adds dependency edges to the workflow graph', () => {
    const document = validateWorkflow(
      tasks([
        compute('a', '1'),
        compute('b', '1', [
          'a',
        ]),
      ]),
    );
    expect(workflowGraph(document.root).edges).toEqual([
      {
        from: 'tasks',
        to: 'a',
      },
      {
        from: 'tasks',
        to: 'b',
      },
      {
        from: 'a',
        to: 'b',
        kind: 'dependency',
      },
    ]);
  });
});

describe('parking a document', () => {
  const DAY = 864e5;
  const THREAD = {
    threadId: 't',
  };
  /** Two days, longer than one timer can hold, and as long as it takes. */
  const TIMEOUTS = [
    2 * DAY,
    30 * DAY,
    undefined,
  ];

  function inbox(mailbox: string[]) {
    return defineSource({
      events: {
        reply: z.object({
          text: z.string(),
        }),
      },
      async start({ emit, cursor, signal }) {
        let next = cursor === null ? 0 : Number(cursor) + 1;
        while (!signal.aborted) {
          const text = mailbox[next];
          if (text === undefined) {
            await sleep(2);
            continue;
          }
          await emit({
            type: 'reply',
            id: `reply-${next}`,
            cursor: String(next),
            payload: {
              text,
            },
          });
          next += 1;
        }
      },
    });
  }

  function waiting(timeoutMs?: number): WorkflowDocument {
    return {
      ...tasks([
        compute('a', "'first'"),
        {
          kind: 'wait',
          id: 'w',
          connection: 'inbox',
          event: 'reply',
          timeoutMs,
        },
        compute('d', "outputs.a & ' then ' & outputs.w.event.payload.text", [
          'a',
          'w',
        ]),
      ]),
      connections: {
        inbox: {
          events: [
            'reply',
          ],
        },
      },
    };
  }

  type Graph = ConstructorParameters<typeof AgentHarness>[0]['agentGraph'];

  function harnessOn(storage: StorageAdapter, mailbox: string[], agentGraph?: Graph): AgentHarness {
    return new AgentHarness({
      name: 'documents',
      params: {},
      agentGraph,
      connections: {
        inbox: inbox(mailbox),
      },
      environment: {
        storage: {
          adapter: storage,
          lease: {
            waitMs: 0,
          },
          park: {
            // Time for a woken turn to read a reply already in the mailbox before it parks again.
            graceMs: 1e2,
            autoWake: false,
          },
        },
      },
    });
  }

  const asAgentGraph = (document: WorkflowDocument): Graph =>
    workflow({
      id: 'document',
      document,
    });

  /** The document runs inside a step of the turn, on that step's own context. */
  const insideAStep = (document: WorkflowDocument): Graph =>
    runCode<ContextData, string, string>({
      id: 'host',
      execute: async (input, ctx: Context) =>
        String(
          await parseAndRunWorkflow({
            json: JSON.stringify(document),
            harness: ctx.harness,
            ctx,
            input,
            connections: {
              inbox: {
                events: [
                  'reply',
                ],
              },
            },
            tools: [],
          }),
        ),
    });

  it.each(
    TIMEOUTS.flatMap((timeoutMs) => [
      [
        'workflow() as the agentGraph',
        timeoutMs,
        asAgentGraph,
      ] as const,
      [
        'parseAndRunWorkflow on a turn step ctx',
        timeoutMs,
        insideAStep,
      ] as const,
    ]),
  )('%s parks on a %p ms wait and resumes in a new harness', async (_name, timeoutMs, graph) => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const mailbox: string[] = [];
    const first = harnessOn(storage, mailbox, graph(waiting(timeoutMs)));
    await first.execute('{}', THREAD);
    const { parked } = await first.getAgentResponse(THREAD);
    assert(parked);
    // With no deadline, nothing but the reply ends the wait: there is no time to wake it.
    expect(parked.wakeAt === undefined).toBe(timeoutMs === undefined);
    expect((await first.getNextWakeTime()) === undefined).toBe(timeoutMs === undefined);
    await first.close();

    mailbox.push('hello');
    const second = harnessOn(storage, mailbox, graph(waiting(timeoutMs)));
    expect(await second.wake(THREAD)).toEqual([
      't',
    ]);
    const { text } = await second.getAgentResponse(THREAD);
    expect(JSON.parse(text)[2]).toEqual({
      stepId: 'd',
      status: 'fulfilled',
      value: 'first then hello',
    });
    await second.close();
  });

  it('parseAndRunWorkflow on a context of its own never parks: it holds the process until the event', async () => {
    const mailbox: string[] = [];
    const harness = harnessOn(
      createInMemoryStorage({
        swap: true,
      }),
      mailbox,
    );
    let done = false;
    const running = parseAndRunWorkflow({
      json: JSON.stringify(waiting(30 * DAY)),
      harness,
      ctx: harness.createContext(),
      input: '{}',
      connections: {
        inbox: {
          events: [
            'reply',
          ],
        },
      },
      tools: [],
    }).finally(() => {
      done = true;
    });
    await sleep(30);
    expect(done).toBe(false);
    mailbox.push('hello');
    expect(JSON.parse(String(await running))[2].value).toBe('first then hello');
    await harness.close();
  });

  it("onFailure: 'hold' keeps the graph open for a decision", async () => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const document: WorkflowDocument = {
      version: 1,
      root: {
        kind: 'inParallel',
        id: 'tasks',
        mode: 'settle',
        merge: 'results',
        onFailure: 'hold',
        paths: [
          compute('a', "$error('a broke')"),
          compute('b', "'b read ' & $string(outputs.a.n)", [
            'a',
          ]),
          compute('c', "'c'"),
          compute('d', "'d'", [
            'c',
          ]),
          compute('e', "'e'", [
            'b',
          ]),
        ],
      },
    };
    const first = harnessOn(storage, [], asAgentGraph(document));
    await first.execute('{}', THREAD);
    expect((await first.getAgentResponse(THREAD)).parked).toEqual({});
    const stored = await first.getStoredThread('t');
    expect(stored?.paths?.map((path) => `${path.id}:${path.status}`)).toEqual([
      'a:held',
      'b:blocked',
      'c:done',
      'd:done',
      'e:blocked',
    ]);
    await first.close();

    const second = harnessOn(storage, [], asAgentGraph(document));
    for (const decision of [
      {
        callId: 'e',
        action: 'deny',
      },
      {
        callId: 'a',
        output: {
          n: 1,
        },
      },
    ] as const) {
      await second.execute(
        {
          type: 'noetic:decision',
          ...decision,
        },
        THREAD,
      );
    }
    // The output is written as the text a node gives, so it reads like the node's own.
    const { text } = await second.getAgentResponse(THREAD);
    expect(JSON.parse(text)).toEqual([
      {
        stepId: 'a',
        status: 'fulfilled',
        value: {
          n: 1,
        },
      },
      {
        stepId: 'b',
        status: 'fulfilled',
        value: 'b read 1',
      },
      {
        stepId: 'c',
        status: 'fulfilled',
        value: 'c',
      },
      {
        stepId: 'd',
        status: 'fulfilled',
        value: 'd',
      },
      {
        stepId: 'e',
        status: 'skipped',
      },
    ]);
    await second.close();
  });

  it('$steps holds an output given to a path, for the graph and what follows it', async () => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const document: WorkflowDocument = {
      version: 1,
      root: {
        kind: 'sequence',
        id: 'all',
        steps: [
          {
            kind: 'inParallel',
            id: 'tasks',
            mode: 'settle',
            merge: 'results',
            onFailure: 'hold',
            paths: [
              compute('a', "$error('a broke')"),
              compute('b', '$steps.a.n + 1', [
                'a',
              ]),
            ],
          },
          compute('sum', '$steps.a.n + $steps.b'),
        ],
      },
    };
    const harness = harnessOn(storage, [], asAgentGraph(document));
    await harness.execute('{}', THREAD);
    expect((await harness.getAgentResponse(THREAD)).parked).toEqual({});
    await harness.execute(
      {
        type: 'noetic:decision',
        callId: 'a',
        output: {
          n: 1,
        },
      },
      THREAD,
    );
    expect((await harness.getAgentResponse(THREAD)).text).toBe('3');
    await harness.close();
  });

  it('names the path of each item by the fork and the item', async () => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const harness = harnessOn(
      storage,
      [],
      asAgentGraph({
        version: 1,
        root: {
          kind: 'sequence',
          id: 'all',
          steps: [
            compute('list', "[{ 'n': 1 }, { 'n': 2 }]"),
            {
              kind: 'inParallel',
              id: 'tasks',
              mode: 'settle',
              merge: 'results',
              onFailure: 'hold',
              each: compute('worker', "n = 1 ? $error('broke') : n"),
            },
          ],
        },
      }),
    );
    await harness.execute('go', THREAD);
    expect((await harness.getAgentResponse(THREAD)).parked).toEqual({});
    await harness.execute(
      {
        type: 'noetic:decision',
        callId: 'tasks-item-0',
        output: 'by hand',
      },
      THREAD,
    );
    const { text } = await harness.getAgentResponse(THREAD);
    expect(JSON.parse(text)).toMatchObject([
      {
        value: 'by hand',
      },
      {
        value: 2,
      },
    ]);
    await harness.close();
  });

  it("onFailure only goes on mode 'settle'", () => {
    const document = tasks(
      [
        compute('a', "'a'"),
      ],
      {
        mode: 'all',
      },
    );
    expect(
      issuesOf({
        ...document,
        root: {
          ...document.root,
          onFailure: 'hold',
        },
      }).join(),
    ).toContain("only goes on an inParallel node in mode 'settle'");
  });
});
