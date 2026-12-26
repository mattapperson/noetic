/**
 * Code that starts three steps with one id, each with one action of its own, and hosts that die in
 * between. What becomes of the actions is what counts: none takes place twice unless a person said
 * so.
 */

import type { ContextData, Step, StorageAdapter } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { z } from 'zod';
import type { inParallel } from '../../src/builders/control-flow-builders';
import type { spawn } from '../../src/builders/spawn-builder';
import type { callModel, invokeTool, runCode, step } from '../../src/builders/step-builders';
import type { tool } from '../../src/builders/tool-builder';
import type {
  createInMemoryConnection,
  inMemoryRefusal,
} from '../../src/connections/in-memory-connection';
import type { AgentHarness } from '../../src/harness/agent-harness';
import type { FakeOpenRouter } from '../_helpers';
import { startFakeOpenRouter } from '../_helpers';
import { faulty, leaseElsewhere, storageOf, THREAD } from './_worker';

//#region Types

/** The release under test, or an earlier one. */
export interface Release {
  readonly AgentHarness: typeof AgentHarness;
  readonly callModel: typeof callModel;
  readonly createInMemoryConnection: typeof createInMemoryConnection;
  readonly inMemoryRefusal: typeof inMemoryRefusal;
  readonly inParallel: typeof inParallel;
  readonly invokeTool: typeof invokeTool;
  readonly runCode: typeof runCode;
  readonly spawn: typeof spawn;
  readonly step: typeof step;
  readonly tool: typeof tool;
}

/** What acts: a `durable` tool, or an operation of a connection. */
export const ACTIONS = [
  'tool',
  'once operation',
  'operation with effects',
  'agent in spawn',
  'agent in inParallel',
  'tool in runCode',
] as const;
export type ActionKind = (typeof ACTIONS)[number];

/** How far the first step was when the host died. */
export const STATES = [
  'finished',
  'cut off',
  'waiting',
  'failed and run again',
] as const;
export type State = (typeof STATES)[number];

/** `changed`: each host gives each step another input, as one with the time in it. */
export const INPUTS = [
  'same',
  'changed',
  'equal',
] as const;
export type Input = (typeof INPUTS)[number];

export interface Turn {
  readonly action: ActionKind;
  readonly state: State;
  readonly input: Input;
}

/** One host that goes on with a turn. */
export interface Hop {
  /** The numbers of the steps, in the order that the code starts them in. */
  readonly order: ReadonlyArray<number>;
  /**
   * Where it dies: in the first action that it begins, or once all steps are done. It ends the turn
   * without.
   */
  readonly dies?: 'in an action' | 'at the end';
  /** A person has a turn that is stuck go on. `Outcome.asked` counts it. */
  readonly isContinued?: true;
}

/** An action that began and did not fail: the number of its step, and the key that an operation got. */
interface Begun {
  readonly at: number;
  readonly key?: string;
}

export interface Outcome {
  readonly begun: Begun[];
  /** What a person was asked: the reason and the number of the step. */
  readonly asked: string[];
  /** The result of each step, or how the turn failed. */
  readonly end: string;
}

type Records = Array<
  [
    string,
    unknown,
  ]
>;
/** What a host left when it died. */
export interface Left {
  readonly records: Records;
  readonly begun: Begun[];
}

type Flow = Step<ContextData, string, string>;

interface Host {
  readonly release: Release;
  readonly turn: Turn;
  readonly storage: StorageAdapter;
  /** Which host of the turn it is, from 0. */
  readonly hop: number;
  readonly order: ReadonlyArray<number>;
  /** The action of step `at`. */
  readonly act: (at: number, key?: string) => Promise<string>;
  /** Before step `at` starts. */
  readonly before?: (at: number) => Promise<void>;
  readonly atEnd?: () => Promise<void>;
}

//#endregion

//#region Helpers

const FAILURE = 'try again';
const never = (): Promise<never> => new Promise(() => undefined);

/** Whether the step is only told from others with its id by its input and its code. */
export const isComposite = (action: ActionKind): boolean =>
  action.startsWith('agent') || action === 'tool in runCode';

export const isOperation = (action: ActionKind): boolean => action.includes('operation');

export const nameOf = ({ action, state, input }: Turn): string =>
  `${action}, ${state}, ${input} input`;

async function until(isSo: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const last = Date.now() + 4e3;
  while (!(await isSo())) {
    if (Date.now() > last) {
      throw new Error(`not in time: ${what}`);
    }
    await Bun.sleep(1);
  }
}

/** A model that calls `pays` until that has worked. It is told which step it is for. */
export function startModel(): FakeOpenRouter {
  const server: FakeOpenRouter = startFakeOpenRouter((input) => {
    const at = /step (\d)/.exec(server.rounds.at(-1)?.instructions ?? '')?.[1] ?? '';
    const paid = /(?:earlier|later) \d/.exec(JSON.stringify(input))?.[0];
    if (paid) {
      return [
        {
          type: 'message',
          id: `m${crypto.randomUUID()}`,
          role: 'assistant',
          status: 'completed',
          content: [
            {
              type: 'output_text',
              text: paid,
              annotations: [],
            },
          ],
        },
      ];
    }
    const id = crypto.randomUUID().slice(0, 12);
    return [
      {
        type: 'function_call',
        id: `f${id}`,
        call_id: `call_${id}`,
        name: 'pays',
        arguments: JSON.stringify({
          order: Number(at),
        }),
        status: 'completed',
      },
    ];
  });
  return server;
}

function stepOf({ release, turn, act }: Host, at: number): Flow {
  const args = {
    order: at,
  };
  if (isOperation(turn.action)) {
    return frameworkCast<Flow>(
      release.step.call({
        id: 'pays',
        connection: 'bank',
        op: 'pays',
        args,
      }),
    );
  }
  const pays = release.tool({
    name: 'pays',
    description: 'pays',
    input: z.object({
      order: z.number(),
    }),
    output: z.string(),
    durable: true,
    needsApproval: turn.state === 'waiting' && at === 0,
    execute: () => act(at),
  });
  const invokes = frameworkCast<Flow>(
    release.invokeTool({
      id: 'pays',
      args,
      tool: pays,
    }),
  );
  const agent = frameworkCast<Flow>(
    release.callModel({
      id: 'agent',
      model: 'test/m',
      instructions: `step ${at}`,
      tools: [
        pays,
      ],
    }),
  );
  const flows: Record<string, () => Flow> = {
    tool: () => invokes,
    'tool in runCode': () =>
      release.runCode<ContextData, string, string>({
        id: 'holds',
        execute: (input, ctx) => ctx.harness.run(invokes, input, ctx),
      }),
    'agent in spawn': () =>
      release.spawn<ContextData, string, string>({
        id: 'holds',
        child: agent,
      }),
    'agent in inParallel': () =>
      release.inParallel<ContextData, string, string>({
        id: 'holds',
        mode: 'all',
        paths: [
          release.spawn<ContextData, string, string>({
            id: 'path',
            child: agent,
          }),
        ],
        merge: (all) => all.join(),
      }),
  };
  const flow = flows[turn.action];
  if (!flow) {
    throw new Error(turn.action);
  }
  return flow();
}

function hostOf(host: Host, model: FakeOpenRouter): AgentHarness {
  const { release, turn, storage, hop, order, act, before, atEnd } = host;
  const inputs: Record<Input, (at: number) => string> = {
    same: (at) => `go ${at}`,
    changed: (at) => `go ${at} at ${hop}`,
    equal: () => 'go',
  };
  const runs = async (
    at: number,
    run: (step: Flow, input: string) => Promise<string>,
  ): Promise<string> => {
    await before?.(at);
    const once = (): Promise<string> => run(stepOf(host, at), inputs[turn.input](at));
    return once().catch((error: unknown) => {
      if (!String(error).includes(FAILURE)) {
        throw error;
      }
      return once();
    });
  };
  return new release.AgentHarness({
    name: 'left',
    params: {},
    callModelDefaults: {
      provider: 'openrouter',
      apiKey: 'sk-test',
      baseUrl: model.baseUrl,
    },
    connections: {
      bank: {
        provider: release.createInMemoryConnection({
          instance: 'fixed',
          operations: {
            pays: {
              ...(turn.action === 'once operation'
                ? {
                    once: true,
                  }
                : {
                    effects: true,
                  }),
              run: (args, { idempotencyKey }) =>
                act(
                  z
                    .object({
                      order: z.number(),
                    })
                    .parse(args).order,
                  idempotencyKey,
                ),
            },
          },
        }),
      },
    },
    agentGraph: release.runCode<ContextData, string, string>({
      id: 'code',
      execute: async (_input, ctx) => {
        const all: string[] = [];
        await Promise.all(
          order.map(async (at) => {
            all[at] = await runs(at, (flow, input) => ctx.harness.run(flow, input, ctx));
          }),
        );
        await atEnd?.();
        return all.join();
      },
    }),
    environment: {
      storage: {
        adapter: storage,
        park: {
          graceMs: 0,
          autoWake: false,
        },
      },
    },
  });
}

async function recordsOf(storage: StorageAdapter): Promise<Records> {
  const keys = (await storage.list('')).filter((key) => !key.startsWith('turn-lease:')).sort();
  return Promise.all(
    keys.map(
      async (
        key,
      ): Promise<
        [
          string,
          unknown,
        ]
      > => [
        key,
        await storage.get(key),
      ],
    ),
  );
}

async function storageWith(records: Records): Promise<StorageAdapter> {
  const storage = storageOf('swap');
  for (const [key, value] of records) {
    await storage.set(key, structuredClone(value));
  }
  await leaseElsewhere(storage, 0);
  return storage;
}

/** Counts what is written, to know when a host has come to rest. */
function counted(storage: StorageAdapter): {
  storage: StorageAdapter;
  rests: () => Promise<void>;
} {
  let last = Date.now();
  const { swap } = storage;
  const wrote = async <V>(writes: Promise<V>): Promise<V> => {
    const value = await writes;
    last = Date.now();
    return value;
  };
  return {
    storage: {
      get: storage.get,
      list: storage.list,
      set: (key, value) => wrote(storage.set(key, value)),
      delete: (key) => wrote(storage.delete(key)),
      ...(swap && {
        swap: (key, prev, next) => wrote(swap(key, prev, next)),
      }),
    },
    rests: () => until(() => Date.now() - last > 15, 'rest'),
  };
}

//#endregion

//#region Public API

/** What `release` leaves of `turn` when its host dies: step 0 in its state, 1 finished, 2 not begun. */
export async function leaves(
  release: Release,
  {
    turn,
    model,
    steps,
  }: {
    turn: Turn;
    model: FakeOpenRouter;
    steps: number;
  },
): Promise<Left> {
  const own = storageOf('swap');
  const dying = faulty(own, 'fails');
  const writes = counted(dying.storage);
  let hasFailed = turn.state !== 'failed and run again';
  const begun: Begun[] = [];
  let finished = 0;
  let isIn = false;
  const host = hostOf(
    {
      release,
      turn,
      storage: writes.storage,
      hop: 0,
      order: Array.from(
        {
          length: steps,
        },
        (_step, at) => at,
      ),
      before: (at) => (at === 2 ? never() : Promise.resolve()),
      atEnd: never,
      act: async (at, key) => {
        if (at === 0 && !hasFailed) {
          hasFailed = true;
          throw isOperation(turn.action)
            ? release.inMemoryRefusal('not_found', FAILURE)
            : new Error(FAILURE);
        }
        begun.push({
          at,
          key,
        });
        if (at === 0 && turn.state === 'cut off') {
          isIn = true;
          return never();
        }
        finished += 1;
        return `earlier ${at}`;
      },
    },
    model,
  );
  await host.execute('go', {
    ...THREAD,
    messageId: 'm-1',
  });
  const isOpen = turn.state === 'cut off' || turn.state === 'waiting';
  await until(() => finished >= (isOpen ? 1 : 2), nameOf(turn));
  if (turn.state === 'cut off') {
    await until(() => isIn, nameOf(turn));
  }
  if (turn.state === 'waiting') {
    await until(async () => (await host.pending(THREAD)).length === 1, nameOf(turn));
  }
  await writes.rests();
  dying.die();
  return {
    records: await recordsOf(own),
    begun,
  };
}

/** Goes on with a turn over all of `hops`. Whatever is asked is allowed. `begun` is over all hosts. */
export async function goesOn(
  release: Release,
  {
    turn,
    model,
    left,
    hops,
  }: {
    turn: Turn;
    model: FakeOpenRouter;
    left: Left;
    hops: ReadonlyArray<Hop>;
  },
): Promise<Outcome> {
  const begun = [
    ...left.begun,
  ];
  const asked: string[] = [];
  let { records } = left;
  let end = 'open';
  for (const [index, { order, dies, isContinued }] of hops.entries()) {
    const own = await storageWith(records);
    const dying = faulty(own, 'fails');
    const writes = counted(dying.storage);
    let isStopped = false;
    let given: string | undefined;
    const host = hostOf(
      {
        release,
        turn,
        storage: writes.storage,
        hop: index + 1,
        order,
        act: async (at, key) => {
          if (isStopped && dies) {
            return never();
          }
          begun.push({
            at,
            key,
          });
          if (dies === 'in an action') {
            isStopped = true;
            return never();
          }
          return `later ${at}`;
        },
        atEnd: async () => {
          if (dies) {
            isStopped = true;
            await never();
          }
        },
      },
      model,
    );
    await host.execute('go', {
      ...THREAD,
      messageId: 'm-1',
    });
    const listens = (): void => {
      host.getAgentResponse(THREAD).then(
        ({ text }) => {
          given = text;
        },
        async (error: unknown) => {
          if (isContinued && String(error).includes('stuck')) {
            asked.push('continue');
            await host.execute(
              {
                type: 'noetic:decision',
                action: 'continue',
              },
              THREAD,
            );
            listens();
            return;
          }
          given = String(error);
        },
      );
    };
    listens();
    const last = Date.now() + 5e3;
    while (given === undefined && !isStopped && Date.now() < last) {
      for (const { callId, questionId, argsHash, reason, args } of await host.pending(THREAD)) {
        asked.push(`${reason} ${JSON.stringify(args)}`);
        await host.execute(
          {
            type: 'noetic:decision',
            callId,
            questionId,
            argsHash,
            action: 'allow',
          },
          THREAD,
        );
      }
      await Bun.sleep(1);
    }
    if (given !== undefined || !isStopped) {
      await host.close();
      end = given ?? 'never';
      break;
    }
    await writes.rests();
    dying.die();
    records = await recordsOf(own);
  }
  return {
    begun,
    asked: asked.map((one) => one.replace(/\{"order":(\d)\}/, '$1')).sort(),
    end,
  };
}

//#endregion
