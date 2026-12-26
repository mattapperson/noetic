// One thread with several people on it, each with a Workflow instance of their own.

import { Database } from 'bun:sqlite';
import { expect } from 'bun:test';
import assert from 'node:assert';
import type {
  CallModelRequest,
  Context,
  ContextData,
  ExecuteOptions,
  StorageAdapter,
} from '@noetic-tools/core';
import { AgentHarness, callModel, defineSource, runCode, step, tool } from '@noetic-tools/core';
import { z } from 'zod';
import { createD1Storage } from '../src/d1-storage';
import { createDurableObjectStorage } from '../src/durable-object-storage';
import type { TurnOutcome } from '../src/workflow-turn';
import { runTurn } from '../src/workflow-turn';
import type { FakeInstance } from './_helpers';
import { fakeD1, fakeInstance, fakeObjectSql, HOUR, model } from './_helpers';

//#region Fixtures

type HarnessOptions = ConstructorParameters<typeof AgentHarness>[0];

export type Person = 'alice' | 'bob' | 'carol';

export const THREAD = {
  threadId: 't',
};

/** The model calls made for each person's message, by the tools they were made with. */
export type Seen = Array<{
  asked: string;
  tools: string[];
}>;

/** What a run of the flow found on its context, by the message it was for, and the tools of all its model calls. */
export type Runs = Array<
  Seen[number] & {
    resourceId: string | undefined;
    state: unknown;
    executionId: string;
  }
>;

export interface World {
  storage: () => StorageAdapter;
  approvals: Set<string>;
  /** Whose message needs no approval: their turn finishes in one go. */
  approvedAhead: Set<string>;
  clock: {
    t: number;
  };
  seen: Seen;
  runs: Runs;
  /** Whose turn fails. */
  failing: Set<string>;
  /** Holds back the model's reply to each person's message until it resolves. */
  held: Map<string, Promise<void>>;
}

/** Each keeps its rows in one database: D1 has no `swapGuarded`, and a Durable Object has. */
export const storages = {
  D1: (db: Database): StorageAdapter =>
    createD1Storage({
      database: fakeD1(db),
    }),
  'a Durable Object': (db: Database): StorageAdapter =>
    createDurableObjectStorage({
      sql: fakeObjectSql(db),
    }),
};

export function world(storage: (db: Database) => StorageAdapter = storages.D1): World {
  const db = new Database(':memory:');
  return {
    storage: () => storage(db),
    approvals: new Set(),
    approvedAhead: new Set(),
    clock: {
      t: 1e6,
    },
    seen: [],
    runs: [],
    failing: new Set(),
    held: new Map(),
  };
}

/** Options that name their owner: a tool called after them, their resource and their state. */
export function optionsOf(person: Person): ExecuteOptions {
  return {
    resourceId: person,
    state: {
      owner: person,
    },
    tools: [
      tool({
        name: `tool_of_${person}`,
        description: person,
        input: z.object({}),
        output: z.string(),
        execute: async () => person,
      }),
    ],
  };
}

/** With `waitMs`, how long a Worker waits for a lease another one holds. */
export function environmentOf(
  adapter: StorageAdapter,
  waitMs?: number,
): HarnessOptions['environment'] {
  return {
    storage: {
      adapter,
      lease: {
        waitMs,
      },
      park: {
        graceMs: 60,
        autoWake: false,
      },
    },
  };
}

const ApprovalSchema = z.object({
  payload: z.object({
    of: z.string(),
  }),
});

/** The text of the last message a person sent: the one the turn is for. */
function messageOf(ctx: Context): string {
  const last = ctx.itemLog.items.findLast(
    (item) => item.type === 'message' && item.role === 'user',
  );
  const { content } = z
    .object({
      content: z.array(
        z.object({
          text: z.string(),
        }),
      ),
    })
    .parse(last);
  return content.map(({ text }) => text).join('');
}

/** Plans, waits for the approval of its own message unless it is approved ahead, and answers `for <message>`. */
export function worker(w: World, over: Partial<HarnessOptions> = {}): AgentHarness {
  const reply = model('a');
  const ask = async (request: CallModelRequest, asked: string) => {
    const tools = (request.tools ?? []).map(({ name }) => name);
    w.seen.push({
      asked,
      tools,
    });
    w.runs.findLast((run) => run.asked === asked)?.tools.push(...tools);
    await w.held.get(asked);
    return reply.call(request);
  };
  const think = (id: string) =>
    callModel<ContextData, string, string>({
      id,
      model: 'test/model',
    });
  let asked = '';
  return new AgentHarness({
    name: 'worker',
    params: {},
    agentGraph: runCode<ContextData, string, string>({
      id: 'flow',
      execute: async (_input, ctx) => {
        const input = messageOf(ctx);
        asked = input;
        w.runs.push({
          asked,
          resourceId: ctx.resourceId,
          state: ctx.state,
          executionId: ctx.id,
          tools: [],
        });
        await ctx.harness.run(think('plan'), input, ctx);
        if (w.failing.has(input)) {
          throw new Error(`failed for ${input}`);
        }
        if (w.approvedAhead.has(input)) {
          return `for ${input}`;
        }
        await ctx.harness
          .run(
            step.wait({
              id: 'wait',
              connection: 'inbox',
              event: 'approval',
              timeoutMs: 24 * HOUR,
              filter: (event) => ApprovalSchema.parse(event).payload.of === input,
            }),
            undefined,
            ctx,
          )
          .catch(answerLate);
        asked = input;
        await ctx.harness.run(think('answer'), input, ctx);
        return `for ${input}`;
      },
    }),
    now: () => w.clock.t,
    connections: {
      inbox: defineSource({
        events: {
          approval: ApprovalSchema.shape.payload,
        },
        async start({ emit, signal }) {
          const sent = new Set<string>();
          while (!signal.aborted) {
            for (const of of w.approvals.difference(sent)) {
              sent.add(of);
              await emit({
                type: 'approval',
                id: of,
                cursor: of,
                payload: {
                  of,
                },
              });
            }
            await new Promise((resolve) => setTimeout(resolve, 2));
          }
        },
      }),
    },
    environment: environmentOf(w.storage()),
    _testCallModel: (request) => ask(request, asked),
    ...over,
  });
}

/** A wait that ran out of time is answered all the same. Any other failure stands. */
function answerLate(error: unknown): void {
  if (!String(error).includes('saw no matching')) {
    throw error;
  }
}

async function retried<T>(
  callback: () => Promise<T>,
  attempts: number,
  between?: () => Promise<unknown>,
): Promise<T> {
  return callback().catch(async (error: unknown) => {
    if (attempts <= 1) {
      throw error;
    }
    await between?.();
    return retried(callback, attempts - 1, between);
  });
}

/** One person's Workflow instance. */
export interface Flow {
  instance: FakeInstance;
  outcome: Promise<TurnOutcome>;
}

export function start(
  w: World,
  person: Person,
  over: {
    harness: AgentHarness;
    deliveryMode?: ExecuteOptions['deliveryMode'];
    instance?: FakeInstance;
    /** How often a step that throws is run in all. Workflows retries it; the default here is not to. */
    attempts?: number;
    /** What happens while Workflows waits to run a step that threw again. */
    between?: () => Promise<unknown>;
  },
): Flow {
  const instance = over.instance ?? fakeInstance();
  const steps = instance.step();
  const outcome = runTurn({
    harness: over.harness,
    step: {
      ...steps,
      do: (name, callback) =>
        steps.do(name, () => retried(callback, over.attempts ?? 1, over.between)),
    },
    turn: {
      threadId: 't',
      messageId: `m-${person}`,
      input: person,
    },
    options: {
      ...optionsOf(person),
      deliveryMode: over.deliveryMode,
    },
    now: () => w.clock.t,
  });
  outcome.catch(() => undefined);
  return {
    instance,
    outcome,
  };
}

export async function asleep({ instance }: Flow, count: number): Promise<void> {
  for (let i = 0; instance.waits.length < count; i += 1) {
    assert(i < 2e3, `the instance never reached wait ${count}: ran ${instance.ran.join()}`);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

/** Sends the instance its wake, and resolves once it has ended or sleeps again. */
export async function wake(flow: Flow): Promise<TurnOutcome | 'asleep'> {
  const waits = flow.instance.waits.length;
  flow.instance.send();
  return Promise.race([
    flow.outcome,
    asleep(flow, waits + 1).then(() => 'asleep' as const),
  ]);
}

/** Every call made for a person's message had that person's tool, or none: never another's. */
export function expectOwnOptions(seen: Seen): void {
  for (const { asked, tools } of seen) {
    expect(
      tools.filter((name) => name !== `tool_of_${asked}`),
      `for ${asked}`,
    ).toEqual([]);
  }
}

//#endregion
