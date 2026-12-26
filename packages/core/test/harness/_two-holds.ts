/**
 * A thread whose turn waits on two held calls, for tests of the decisions about them.
 */

import { expect } from 'bun:test';
import assert from 'node:assert';
import type {
  ContextData,
  ContextLayer,
  DeliveryMode,
  ExecuteOptions,
  Item,
  SteerPoint,
  Step,
  StorageAdapter,
  Tool,
} from '@noetic-tools/types';
import { frameworkCast, SteerAction } from '@noetic-tools/types';
import { z } from 'zod';
import { callModel } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import type { AgentHarnessOpts, TurnLeaseConfig } from '../../src/harness/harness-options';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import type { FakeOpenRouter } from '../_helpers';
import { startFakeOpenRouter } from '../_helpers';

export const THREAD = {
  threadId: 't',
};

const servers: FakeOpenRouter[] = [];
/** For a test file's `afterEach`. */
export function stopServers(): void {
  for (const server of servers.splice(0)) {
    server.stop();
  }
}

function toolCall(name: string, id = name): unknown {
  return {
    type: 'function_call',
    id: `fc_${id}`,
    call_id: `call_${id}`,
    name,
    arguments: '{}',
    status: 'completed',
  };
}

export const ANSWER = [
  {
    type: 'message',
    id: 'msg_done',
    role: 'assistant',
    status: 'completed',
    content: [
      {
        type: 'output_text',
        text: 'done',
        annotations: [],
      },
    ],
  },
];

/** The first round asks for `a` and `b`, which both need approval; every later one answers. */
export function askOnce(input: ReadonlyArray<unknown>): unknown[] {
  return JSON.stringify(input).includes('function_call_output')
    ? ANSWER
    : [
        toolCall('a'),
        toolCall('b'),
      ];
}

/** Two rounds, one after the other, ask for `a` under the same call id. */
export function askTwiceForA(input: ReadonlyArray<unknown>): unknown[] {
  const answers = JSON.stringify(input).split('"function_call_output"').length - 1;
  return answers < 2
    ? [
        toolCall('a'),
      ]
    : ANSWER;
}

/** As `askOnce`, but a round that has heard `text` asks for `a` once more. */
export function askAgainAfter(text: string): typeof askOnce {
  return (input) => {
    const sent = JSON.stringify(input);
    const hasAsked = sent.includes('"call_again"');
    return sent.includes(`"${text}"`) && !hasAsked
      ? [
          toolCall('a', 'again'),
        ]
      : askOnce(input);
  };
}

export type Agent = Step<ContextData, string, string>;

/** `runA` runs in the body of `a`, whose output it gives if it gives one. */
export function twoHolds(
  runA: (harness: AgentHarness) => Promise<unknown> = async () => {},
  reply: Parameters<typeof startFakeOpenRouter>[0] = askOnce,
  toolA: Pick<Tool, 'durable' | 'needsApproval'> = {},
) {
  const server = startFakeOpenRouter(reply);
  servers.push(server);
  const runs: string[] = [];
  const open = (
    storage: StorageAdapter,
    graceMs = 0,
    {
      steerWhileHeld,
      lease,
      turnOptions,
      contextLayers,
      approveToolCall,
      onHeld,
      onHeldFailed,
      now,
      wrap = (agent) => agent,
    }: {
      steerWhileHeld?: 'apply' | 'defer';
      lease?: TurnLeaseConfig;
      turnOptions?: AgentHarnessOpts['turnOptions'];
      contextLayers?: ContextLayer[];
      approveToolCall?: AgentHarnessOpts['approveToolCall'];
      onHeld?: AgentHarnessOpts['onHeld'];
      onHeldFailed?: AgentHarnessOpts['onHeldFailed'];
      now?: AgentHarnessOpts['now'];
      /** What the turn runs, around the agent. */
      wrap?: (agent: Agent) => Agent;
    } = {},
  ): AgentHarness => {
    const guarded = (name: string, run: () => Promise<unknown>, options: typeof toolA = {}) =>
      tool({
        name,
        description: name,
        input: z.object({}),
        output: z.string(),
        needsApproval: true,
        execute: async () => {
          runs.push(name);
          return frameworkCast<string>((await run()) ?? name);
        },
        ...options,
      });
    const harness: AgentHarness = new AgentHarness({
      name: 'decisions',
      params: {},
      steerWhileHeld,
      turnOptions,
      contextLayers,
      approveToolCall,
      onHeld,
      onHeldFailed,
      now,
      agentGraph: wrap(
        callModel<ContextData, string, string>({
          id: 'agent',
          model: 'test/model',
          tools: [
            guarded('a', () => runA(harness), toolA),
            guarded('b', async () => {}),
          ],
        }),
      ),
      callModelDefaults: {
        provider: 'openrouter',
        apiKey: 'sk-test',
        baseUrl: server.baseUrl,
      },
      environment: {
        storage: {
          adapter: storage,
          lease,
          park: {
            graceMs,
          },
        },
      },
    });
    return harness;
  };
  return {
    server,
    runs,
    open,
  };
}

export function allow(name: 'a' | 'b' | 'again', questionId?: string) {
  return {
    type: 'noetic:decision',
    callId: `call_${name}`,
    questionId,
    action: 'allow',
  } as const;
}

/** Answers the question that is open about call `name` now. */
export async function allowOpen(harness: AgentHarness, name: 'a' | 'b' | 'again'): Promise<void> {
  const open = await harness.pending(THREAD);
  const question = open.find(({ callId }) => callId === `call_${name}`);
  await harness.execute(
    [
      allow(name, question?.questionId),
    ],
    THREAD,
  );
}

/** Park the thread's turn on both calls. */
export async function park(harness: AgentHarness, options?: ExecuteOptions): Promise<void> {
  await harness.execute('start', {
    ...THREAD,
    ...options,
  });
  const response = await harness.getAgentResponse(THREAD);
  assert(response.parked);
  expect(await harness.pending(THREAD)).toHaveLength(2);
}

/** Fails, rather than hangs, when `work` does not settle in time. */
export function within<T>(work: Promise<T>, what: string, ms = 2e3): Promise<T> {
  return Promise.race([
    work,
    Bun.sleep(ms).then(() => expect.unreachable(`${what} did not settle within ${ms} ms`)),
  ]);
}

export const durable = (): StorageAdapter =>
  createInMemoryStorage({
    swap: true,
  });

const CallOutputSchema = z.object({
  type: z.literal('function_call_output'),
  call_id: z.string(),
  output: z.string(),
});

const UserTextSchema = z.object({
  role: z.literal('user'),
  content: z.string(),
});

/** The user texts of the last model call, in order. */
export function sentTexts(server: FakeOpenRouter): string[] {
  const input = server.rounds.at(-1)?.input;
  assert(input);
  return input.flatMap((entry) => {
    const parsed = UserTextSchema.safeParse(entry);
    return parsed.success
      ? [
          parsed.data.content,
        ]
      : [];
  });
}

export function userText(text: string): Item {
  return {
    id: `item-${text}`,
    type: 'message',
    role: 'user',
    status: 'completed',
    content: [
      {
        type: 'input_text',
        text,
      },
    ],
  };
}

export const RECORD = 'session:t';
export const LEASE = 'turn-lease:t';

export interface Saved {
  turn?: {
    executionId: string;
    messageIds: string[];
    parked?: unknown;
    answerReady?: boolean;
    stopped?: unknown;
  };
}

export interface Lease {
  term: number;
  cancelled?: {
    executionId: string;
  };
}

export const savedTurn = async (storage: StorageAdapter): Promise<Saved['turn']> =>
  (await storage.get<Saved>(RECORD))?.turn;

export const as = (messageId: string, deliveryMode?: DeliveryMode): ExecuteOptions => ({
  ...THREAD,
  messageId,
  deliveryMode,
});

export const ALLOW_AGAIN = {
  type: 'noetic:decision',
  callId: 'call_again',
  action: 'allow',
} as const;

/** Lets what was just sent get as far as it can. */
export const settle = (): Promise<void> => Bun.sleep(20);

/** Another host holds the lease. Resolves what has it let go. */
export async function holdElsewhere(storage: StorageAdapter): Promise<() => Promise<void>> {
  const hold = async (heldUntil: number): Promise<void> =>
    storage.set(LEASE, {
      term: 1,
      ...(await storage.get<Lease>(LEASE)),
      holder: 'other',
      heldUntil,
    });
  await hold(Date.now() + 1e6);
  return () => hold(0);
}

export const swapOnly = (): StorageAdapter => ({
  ...durable(),
  swapGuarded: undefined,
});

/** Every kind of storage a host may have. */
export const STORAGES: ReadonlyArray<{
  kind: string;
  make: () => StorageAdapter;
}> = [
  {
    kind: 'none',
    make: () => createInMemoryStorage(),
  },
  {
    kind: 'swap',
    make: swapOnly,
  },
  {
    kind: 'swapGuarded',
    make: durable,
  },
];

/** Applies every steer at each of `points`, and lets it wait at any other. */
export function steerLayer(points: ReadonlyArray<SteerPoint>): ContextLayer {
  return frameworkCast<ContextLayer>({
    id: 'steering',
    slot: 0,
    scope: 'execution',
    hooks: {
      onSteer: async ({ point }: { point: SteerPoint }) => ({
        action: points.includes(point) ? SteerAction.Apply : SteerAction.Defer,
      }),
    },
  });
}

/** Gives every steer new items. */
export function rewritingLayer(): ContextLayer {
  return frameworkCast<ContextLayer>({
    id: 'rewriting',
    slot: 0,
    scope: 'execution',
    hooks: {
      onSteer: async ({
        steer,
      }: {
        steer: {
          items: Item[];
        };
      }) => ({
        items: steer.items.map((item) => ({
          ...item,
          id: 'rewritten',
        })),
      }),
    },
  });
}

/** What a host that dies now leaves. Its lease has run out. */
export async function leftIn(
  storage: StorageAdapter,
  make: () => StorageAdapter,
): Promise<StorageAdapter> {
  const left = make();
  for (const key of await storage.list('')) {
    if (key !== LEASE) {
      await left.set(key, structuredClone(await storage.get(key)));
    }
  }
  return left;
}

/** `storage`, with `after` called once each write is made. */
export function writing(
  storage: StorageAdapter,
  after: (key: string) => Promise<void>,
): StorageAdapter {
  const { swap, swapGuarded } = storage;
  const around = async <T>(key: string, write: Promise<T>): Promise<T> => {
    const written = await write;
    await after(key);
    return written;
  };
  return {
    ...storage,
    set: (key, value) => around(key, storage.set(key, value)),
    delete: (key) => around(key, storage.delete(key)),
    swap: swap && ((key, prev, next) => around(key, swap(key, prev, next))),
    swapGuarded: swapGuarded && ((params) => around(params.key, swapGuarded(params))),
  };
}

/** What the model was last told of each call. */
export function toldOf(server: FakeOpenRouter): Record<string, string> {
  const entries = (server.rounds.at(-1)?.input ?? []).flatMap((entry) => {
    const { data } = CallOutputSchema.safeParse(entry);
    return data
      ? [
          [
            data.call_id.replace('call_', ''),
            data.output,
          ],
        ]
      : [];
  });
  return Object.fromEntries(entries);
}

/** Resolves once exactly the calls `names` wait for a person. */
export function untilOpen(harness: AgentHarness, names: ReadonlyArray<string>): Promise<void> {
  const want = names.map((name) => `call_${name}`).join();
  // In a parallel path the id names the call's place too.
  const isOpen = async (): Promise<boolean> =>
    (await harness.pending(THREAD)).map(({ callId }) => callId.replace(/@.*/, '')).join() === want;
  const open = async (): Promise<void> => {
    while (!(await isOpen())) {
      await Bun.sleep(1);
    }
  };
  return within(open(), `the question about ${want}`);
}

/** What `sent` comes to is not what the test is about. */
export const ignore = (sent: Promise<unknown>): Promise<unknown> => sent.catch(() => undefined);

export const LEASED = [
  {
    kind: 'swap',
    make: swapOnly,
  },
  {
    kind: 'swapGuarded',
    make: durable,
  },
] as const;
