/**
 * Once an `abort()` has resolved, on any host, or another host has the turn, no tool of the turn
 * starts here (spec 23a § New or a copy), whichever way its call comes: from a model's round, an
 * `invokeTool` step or an agent over the bridge, and whatever the host that runs the turn was
 * waiting for. The record then does not say that it started.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import type { AcpAgent, AcpSession, ContextData, Step, StorageAdapter } from '@noetic-tools/types';
import { z } from 'zod';
import { callModel, invokeTool, runCode, step } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import { newRun, startFakeOpenRouter, toolCallingAgent } from '../_helpers';
import { askOnce, ignore, LEASE, savedTurn, THREAD, within } from './_two-holds';
import { storageOf, waitingAt } from './_worker';

const servers: Array<{
  stop(): unknown;
}> = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop();
  }
});

const MAX_OPS = 80;
const ROUTES = [
  'a round of a model',
  'an invokeTool step',
  'an agent over the bridge',
] as const;
type Route = (typeof ROUTES)[number];

const CELLS = (
  [
    'swap',
    'guarded',
  ] as const
).flatMap((kind) =>
  ROUTES.flatMap((route) =>
    [
      true,
      false,
    ].map((isDurable) => ({
      kind,
      route,
      isDurable,
    })),
  ),
);

/** An agent that calls `a` in its turn, which ends when it is cancelled. */
function callingAgent(): AcpAgent {
  const agent = toolCallingAgent(
    [
      {
        name: 'a',
        args: {},
      },
    ],
    newRun(),
  );
  const cancellable = (session: AcpSession): AcpSession => ({
    ...session,
    prompt: (opts) =>
      Promise.race([
        session.prompt(opts),
        new Promise<never>((_, reject) => {
          opts.signal?.addEventListener('abort', () => reject(new Error('cancelled')));
        }),
      ]),
  });
  return {
    ...agent,
    connect: async (opts) => {
      const connection = await agent.connect(opts);
      return {
        ...connection,
        newSession: async (options) => cancellable(await connection.newSession(options)),
      };
    },
  };
}

const IntentSchema = z.looseObject({
  argsHash: z.string(),
});

/** What `storage` has that says a call has started: a durable tool's intent, or a bridged call's record. */
async function startsOnRecord(storage: StorageAdapter): Promise<string[]> {
  const started: string[] = [];
  for (const key of await storage.list('execution:')) {
    const value = await storage.get(key);
    const isIntent = key.includes(':intent:') && IntentSchema.safeParse(value).success;
    if (isIntent || JSON.stringify(value).includes('"running":true')) {
      started.push(key);
    }
  }
  return started;
}

/** A host whose turn runs tool `a` once. `run` is its body. */
function hostOn(
  storage: StorageAdapter,
  { route, isDurable }: (typeof CELLS)[number],
  run: () => void,
): AgentHarness {
  const a = tool({
    name: 'a',
    description: 'a',
    input: z.object({}),
    output: z.string(),
    // Left out, what the agent called is on record too. With `false` it is not.
    durable: isDurable || undefined,
    execute: async () => {
      run();
      return 'a';
    },
  });
  const server = startFakeOpenRouter((input) => askOnce(input).slice(0, 1));
  servers.push(server);
  const flows: Record<Route, () => Step<ContextData, string, string>> = {
    'a round of a model': () =>
      callModel<ContextData, string, string>({
        id: 'agent',
        model: 'test/model',
        tools: [
          a,
        ],
      }),
    'an invokeTool step': () =>
      runCode<ContextData, string, string>({
        id: 'flow',
        execute: (_input, ctx) =>
          ctx.harness.run(
            invokeTool({
              id: 'agent',
              tool: a,
            }),
            {},
            ctx,
          ),
      }),
    'an agent over the bridge': () =>
      step.acpAgent<ContextData, string, string>({
        id: 'agent',
        agent: callingAgent(),
        prompt: 'go',
        tools: [
          a,
        ],
      }),
  };
  return new AgentHarness({
    name: 'starts',
    params: {},
    agentGraph: flows[route](),
    callModelDefaults: {
      provider: 'openrouter',
      apiKey: 'sk-test',
      baseUrl: server.baseUrl,
    },
    environment: {
      storage: {
        adapter: storage,
      },
    },
  });
}

/** What another host does with the turn while the host that runs it waits. */
const WAYS = {
  'aborts it': ({ other }) => other.abort(THREAD),
  // The host that waits has let its lease run out.
  'aborts it and goes on with the thread': async ({ other, storage }) => {
    await other.abort(THREAD);
    await storage.delete(LEASE);
    await other.execute('fresh', THREAD);
    await within(other.waitForIdle(), 'the next turn');
  },
  'takes it over': async ({ other, storage }) => {
    await storage.delete(LEASE);
    await other.wake(THREAD);
    // A durable tool that may have run there is asked about.
    while (other.getStatus(THREAD).kind !== 'idle' && (await other.pending(THREAD)).length === 0) {
      await Bun.sleep(1);
    }
  },
} satisfies Record<
  string,
  (thread: { other: AgentHarness; storage: StorageAdapter }) => Promise<unknown>
>;
type Way = keyof typeof WAYS;

/** What the turn's own host still did when each of its operations waited while `way` was done. */
async function sweep(
  cell: (typeof CELLS)[number],
  way: Way,
): Promise<{
  /** The operations after which its tool started. */
  late: number[];
  /** The operations after which the record still said that it had, though it had not. */
  noted: number[];
  tried: number;
}> {
  const late: number[] = [];
  const noted: number[] = [];
  let tried = 0;
  for (let at = 1; at < MAX_OPS; at += 1) {
    const storage = storageOf(cell.kind);
    const waits = waitingAt(storage);
    let runs = 0;
    const runner = hostOn(waits.storage, cell, () => {
      runs += 1;
    });
    const other = hostOn(storage, cell, () => undefined);
    waits.arm(at);
    const turn = ignore(runner.execute('go', THREAD).then(() => runner.waitForIdle()));
    const isHit = await Promise.race([
      waits.reached,
      turn.then(() => false),
    ]);
    if (!isHit) {
      expect(runs).toBe(1);
      break;
    }
    tried = at;
    // Before that there is no turn to lose: it begins after this.
    const hasBegun = (await savedTurn(storage)) !== undefined;
    await WAYS[way]({
      other,
      storage,
    });
    const before = runs;
    waits.goOn();
    await within(turn, `the turn that waited at ${at}`, 4e3);
    if (hasBegun && runs > before) {
      late.push(at);
    }
    // One that has lost the lease may write nothing more.
    if (way === 'aborts it' && runs === 0 && (await startsOnRecord(storage)).length > 0) {
      noted.push(at);
    }
    await other.abort(THREAD);
  }
  return {
    late,
    noted,
    tried,
  };
}

describe.each(CELLS)('$route, durable: $isDurable, on storage with $kind', (cell) => {
  it.each([
    'aborts it',
    'aborts it and goes on with the thread',
    'takes it over',
  ] as const satisfies ReadonlyArray<Way>)('starts no tool of the turn once another host %s', async (way) => {
    const { late, noted, tried } = await sweep(cell, way);
    expect(late).toEqual([]);
    expect(noted).toEqual([]);
    expect(tried).toBeGreaterThan(8);
  }, 6e4);
});
