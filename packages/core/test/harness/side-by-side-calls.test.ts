/**
 * Model calls that run at the same time, whose model gives their tool calls the same ids: each is
 * asked about by itself, and one approval starts one call (spec 23a § What a held call is named by).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { ContextData, HeldCall, Step, ToolExecutionContext } from '@noetic-tools/types';
import { createMessage, frameworkCast, isNoeticError, SteeringAction } from '@noetic-tools/types';
import { z } from 'zod';
import { inParallel } from '../../src/builders/control-flow-builders';
import { spawn } from '../../src/builders/spawn-builder';
import { callModel, invokeTool, runCode } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import type { FakeOpenRouter } from '../_helpers';
import { startFakeOpenRouter } from '../_helpers';
import type { Storage } from './_worker';
import { faulty, leaseElsewhere, STORAGES, storageOf, THREAD } from './_worker';

//#region Helpers

type Flow = Step<ContextData, string, string>;

const servers: FakeOpenRouter[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop();
  }
});

const agent: Flow = callModel<ContextData, string, string>({
  id: 'agent',
  model: 'test/model',
});
const child: Flow = spawn<ContextData, string, string>({
  id: 'child',
  child: agent,
});

/** The two tasks, `y` first on a host that starts them in the other order. */
type Tasks = ReadonlyArray<string>;

const WORK: Record<string, (tasks: Tasks) => Flow> = {
  'parallel paths': () =>
    frameworkCast<Flow>(
      inParallel<ContextData, string, string>({
        id: 'both',
        mode: 'all',
        paths: () =>
          [
            'x',
            'y',
          ].map((task) =>
            runCode<ContextData, string, string>({
              id: task,
              execute: (_input, ctx) => ctx.harness.run(child, `task ${task}`, ctx),
            }),
          ),
        merge: (said) => said.join(' + '),
      }),
    ),
  "children of an `invokeTool` step's tool": () =>
    frameworkCast<Flow>(
      invokeTool({
        id: 'call',
        tool: tool({
          name: 'both',
          description: 'Do both.',
          input: z.object({}),
          output: z.string(),
          execute: async (_args, { harness, ctx }: ToolExecutionContext) => {
            const said = await Promise.all([
              harness.run(child, 'task x', ctx),
              harness.run(child, 'task y', ctx),
            ]);
            return said.join(' + ');
          },
        }),
        args: {},
      }),
    ),
  "model calls of a `runCode` step's own": (tasks) =>
    runCode<ContextData, string, string>({
      id: 'both',
      execute: async (_input, ctx) => {
        const said = await Promise.all(
          tasks.map(async (task) => {
            const { items } = await ctx.harness.callModel({
              model: 'test/model',
              items: [
                createMessage(`task ${task}`, 'user'),
              ],
              tools: [
                ...(ctx.unifiedTools ?? []),
              ],
              ctx,
            });
            const last = items.at(-1);
            assert(last?.type === 'message');
            return last.content.map((part) => ('text' in part ? part.text : '')).join('');
          }),
        );
        return said.toSorted().join(' + ');
      },
    }),
};

async function sees(isSo: () => boolean | Promise<boolean>): Promise<boolean> {
  const end = Date.now() + 3e3;
  while (Date.now() < end) {
    if (await isSo()) {
      return true;
    }
    await Bun.sleep(2);
  }
  return false;
}

interface SceneOptions {
  readonly storage: Storage;
  readonly flow: (tasks: Tasks) => Flow;
  /** Whether both calls have the same arguments. */
  readonly isSame: boolean;
  /** Whether what the host does goes on a cassette. */
  readonly isTaped?: boolean;
}

/** Each task looks something up and then asks for a refund, both under the id `call_0`. */
class Scene {
  readonly runs: string[] = [];
  readonly storage;
  readonly #link;
  readonly #server: FakeOpenRouter;

  constructor(readonly options: SceneOptions) {
    this.storage = storageOf(options.storage);
    this.#link = this.storage && faulty(this.storage, 'is the last of its host');
    this.#server = startFakeOpenRouter((input) => this.#answer(JSON.stringify(input)));
    servers.push(this.#server);
  }

  #answer(asked: string): object[] {
    const task = /task (\w)/.exec(asked)?.[1] ?? 'none';
    const results = [
      ...asked.matchAll(/"output":"([^"]*)"/g),
    ].map(([, output]) => output);
    const call = {
      type: 'function_call',
      id: `fc_${this.#server.rounds.length}`,
      call_id: 'call_0',
      status: 'completed',
    };
    if (results.length === 0) {
      return [
        {
          ...call,
          name: 'lookup',
          arguments: '{}',
        },
      ];
    }
    if (results.length === 1) {
      return [
        {
          ...call,
          name: 'refund',
          arguments: JSON.stringify(
            this.options.isSame
              ? {}
              : {
                  of: task,
                },
          ),
        },
      ];
    }
    return [
      {
        type: 'message',
        id: `msg_${this.#server.rounds.length}`,
        role: 'assistant',
        status: 'completed',
        content: [
          {
            type: 'output_text',
            text: `${task}: ${results[1]?.startsWith('Tool call denied') ? 'no' : results[1]}`,
            annotations: [],
          },
        ],
      },
    ];
  }

  #host(
    adapter = this.storage,
    tasks: Tasks = [
      'x',
      'y',
    ],
  ): AgentHarness {
    const { isTaped } = this.options;
    return new AgentHarness({
      name: 'side-by-side',
      cassette: isTaped,
      params: {},
      agentGraph: this.options.flow(tasks),
      tools: [
        tool({
          name: 'lookup',
          description: 'Look it up.',
          input: z.object({}),
          output: z.string(),
          execute: async () => {
            this.runs.push('lookup');
            return 'found';
          },
        }),
        tool({
          name: 'refund',
          description: 'Give it back.',
          input: z.looseObject({}),
          output: z.string(),
          needsApproval: true,
          execute: async (args) => {
            this.runs.push(`refund ${JSON.stringify(args)}`);
            await Bun.sleep(2);
            return 'yes';
          },
        }),
      ],
      approveToolCall: () => ({
        action: SteeringAction.Hold,
      }),
      callModelDefaults: {
        provider: 'openrouter',
        apiKey: 'sk-test',
        baseUrl: this.#server.baseUrl,
      },
      ...(adapter && {
        environment: {
          storage: {
            adapter,
            ...(!isTaped && {
              park: {
                graceMs: 0,
                autoWake: false,
              },
            }),
          },
        },
      }),
    });
  }

  /** The first host once both calls wait for a person, and what they are. */
  async waiting(): Promise<{
    host: AgentHarness;
    open: ReadonlyArray<HeldCall>;
  }> {
    const host = this.#host(this.#link?.storage);
    await host.execute('go', {
      ...THREAD,
      messageId: 'm-1',
    });
    expect(await sees(async () => (await host.pending(THREAD)).length === 2)).toBe(true);
    if (this.options.storage === 'swap' || this.options.storage === 'guarded') {
      await host.waitForIdle();
    }
    return {
      host,
      open: await host.pending(THREAD),
    };
  }

  /** The first host dies, and another takes its thread, whose code may start its work the other way. */
  async elsewhere(first: AgentHarness, tasks?: Tasks): Promise<AgentHarness> {
    if (!this.storage || !this.#link) {
      return first;
    }
    this.#link.die();
    await leaseElsewhere(this.storage, 0);
    return this.#host(this.storage, tasks);
  }

  /** A host that has only the cassette. */
  replay(): AgentHarness {
    return this.#host();
  }

  /** How often the model was asked. */
  get rounds(): number {
    return this.#server.rounds.length;
  }

  get refunds(): string[] {
    return this.runs.filter((ran) => ran.startsWith('refund'));
  }
}

const decide = (
  host: AgentHarness,
  { callId, argsHash }: Pick<HeldCall, 'callId' | 'argsHash'>,
  action: 'allow' | 'deny',
) =>
  host.execute(
    {
      type: 'noetic:decision',
      callId,
      argsHash,
      action,
    },
    THREAD,
  );

/** Which task the call is of, by what it was asked for with. */
const taskOf = (call: HeldCall): string =>
  z
    .object({
      of: z.string().optional(),
    })
    .parse(call.args).of ?? '?';

//#endregion

describe('two calls with one id that run side by side', () => {
  for (const storage of STORAGES) {
    for (const [name, flow] of Object.entries(WORK)) {
      for (const isSame of [
        true,
        false,
      ]) {
        const args = isSame ? 'the same arguments' : 'arguments of their own';
        for (const actions of [
          [
            'allow',
            'deny',
          ],
          [
            'deny',
            'allow',
          ],
        ] as const) {
          it(`are each told what a person said: ${name} with ${args}, ${actions.join(' then ')} (${storage})`, async () => {
            const scene = new Scene({
              storage,
              flow,
              isSame,
            });
            const { host: first, open } = await scene.waiting();
            expect(new Set(open.map(({ callId }) => callId)).size).toBe(2);
            const host = await scene.elsewhere(first, [
              'y',
              'x',
            ]);
            const said = new Map<string, string>();
            for (const [at, action] of actions.entries()) {
              const call = open[at];
              assert(call);
              said.set(taskOf(call), action === 'allow' ? 'yes' : 'no');
              await decide(host, call, action);
              await Bun.sleep(5);
            }
            const { text } = await host.getAgentResponse(THREAD);
            expect(await host.pending(THREAD)).toEqual([]);
            // Of two that look alike, either may be the one that was approved.
            expect(text.split(' + ')).toEqual(
              isSame
                ? expect.arrayContaining([
                    expect.stringMatching(/yes$/),
                    expect.stringMatching(/no$/),
                  ])
                : [
                    `x: ${said.get('x')}`,
                    `y: ${said.get('y')}`,
                  ],
            );
            const approved = isSame
              ? {}
              : {
                  of: said.get('x') === 'yes' ? 'x' : 'y',
                };
            expect(scene.runs.toSorted()).toEqual([
              'lookup',
              'lookup',
              `refund ${JSON.stringify(approved)}`,
            ]);
          });
        }
      }
    }

    it(`are not decided by the id that they share (${storage})`, async () => {
      const scene = new Scene({
        storage,
        flow: WORK['parallel paths'] ?? expect.unreachable(),
        isSame: true,
      });
      const { host: first, open } = await scene.waiting();
      const host = await scene.elsewhere(first);
      const [one, other] = open;
      assert(one && other);
      const refusal = async (): Promise<string> => {
        const error = await decide(
          host,
          {
            ...one,
            callId: 'call_0',
          },
          'allow',
        ).then(
          () => undefined,
          (failure: unknown) => failure,
        );
        assert(isNoeticError(error));
        expect(error.noeticError.kind).toBe('hold_refused');
        return error.message;
      };
      expect(await refusal()).toContain(one.callId);
      expect(await refusal()).toContain(other.callId);
      await decide(host, one, 'deny');
      // Nor when only one of them is left: that may not be the one that was meant.
      expect(await refusal()).toContain(other.callId);
      expect(scene.refunds).toEqual([]);
      await decide(host, other, 'deny');
      await host.getAgentResponse(THREAD);
      expect(scene.refunds).toEqual([]);
    });
  }
});

describe('two such calls on a cassette', () => {
  for (const [name, flow] of Object.entries(WORK)) {
    for (const isSame of [
      true,
      false,
    ]) {
      it(`each start by their own approval: ${name} with ${isSame ? 'the same arguments' : 'arguments of their own'}`, async () => {
        const scene = new Scene({
          storage: 'plain',
          flow,
          isSame,
          isTaped: true,
        });
        const { host, open } = await scene.waiting();
        const [one, other] = open;
        assert(one && other);
        await decide(host, one, 'allow');
        await decide(host, other, 'deny');
        const { text } = await host.getAgentResponse(THREAD);
        expect(text).toMatch(/yes/);
        expect(text).toMatch(/no$|no /);
        expect(scene.refunds).toEqual([
          `refund ${JSON.stringify(one.args)}`,
        ]);
        await host.close();
        // Another run finds each call's rounds, and asks again about each call that was asked about.
        const rounds = scene.rounds;
        const again = scene.replay();
        await again.execute('go', {
          ...THREAD,
          messageId: 'm-1',
        });
        // The record of a tool step has all that its tool did, so nothing is asked.
        const asks = name.includes('invokeTool') ? 0 : 2;
        expect(
          await sees(
            async () =>
              (await again.pending(THREAD)).length === asks &&
              (asks > 0 || again.getStatus(THREAD).kind === 'idle'),
          ),
        ).toBe(true);
        for (const call of await again.pending(THREAD)) {
          await decide(again, call, call.callId === one.callId ? 'allow' : 'deny');
        }
        expect((await again.getAgentResponse(THREAD)).text).toBe(text);
        expect(scene.rounds).toBe(rounds);
        expect(scene.refunds).toHaveLength(1);
        await again.close();
      });
    }
  }
});

describe('a call that an earlier release held under its own id', () => {
  /** Puts the hold where, and as, that release had it. */
  const asBefore = async (scene: Scene, { callId }: HeldCall): Promise<void> => {
    assert(scene.storage);
    const [key] = (await scene.storage.list('execution:')).filter((at) => at.endsWith(callId));
    assert(key);
    const { round: _round, ...record } = z
      .looseObject({})
      .parse(await scene.storage.get<unknown>(key));
    await scene.storage.delete(key);
    await scene.storage.set(key.replace(callId, 'call_0'), {
      ...record,
      callId: 'call_0',
    });
  };

  for (const storage of [
    'swap',
    'guarded',
  ] satisfies Storage[]) {
    it(`takes the answer it was given (${storage})`, async () => {
      const scene = new Scene({
        storage,
        flow: WORK['parallel paths'] ?? expect.unreachable(),
        isSame: false,
      });
      const { host: first, open } = await scene.waiting();
      const [one, other] = open;
      assert(one && other);
      await asBefore(scene, one);
      const host = await scene.elsewhere(first);
      await decide(
        host,
        {
          ...one,
          callId: 'call_0',
        },
        'allow',
      );
      await decide(host, other, 'deny');
      const { text } = await host.getAgentResponse(THREAD);
      expect(text).toContain(`${taskOf(one)}: yes`);
      expect(scene.refunds).toEqual([
        `refund ${JSON.stringify(one.args)}`,
      ]);
    });

    it(`is asked about once, under its new id (${storage})`, async () => {
      const scene = new Scene({
        storage,
        flow: WORK['parallel paths'] ?? expect.unreachable(),
        isSame: false,
      });
      const { host: first, open } = await scene.waiting();
      const [one, other] = open;
      assert(one && other);
      await asBefore(scene, one);
      const host = await scene.elsewhere(first);
      await decide(host, other, 'deny');
      expect(
        await sees(async () =>
          (await host.pending(THREAD)).some(({ callId }) => callId === one.callId),
        ),
      ).toBe(true);
      expect(await host.pending(THREAD)).toHaveLength(1);
      await decide(host, one, 'allow');
      await host.getAgentResponse(THREAD);
      expect(scene.refunds).toEqual([
        `refund ${JSON.stringify(one.args)}`,
      ]);
    });
  }
});

describe('a call whose id and arguments are those of one that had begun', () => {
  const called = (at: number, name: string): object => ({
    type: 'function_call',
    id: `fc_${name}`,
    call_id: `call_${at}`,
    status: 'completed',
    name,
    arguments: '{}',
  });

  for (const storage of [
    'swap',
    'guarded',
  ] satisfies Storage[]) {
    it(`is not taken for begun itself, in a child of a tool (${storage})`, async () => {
      const paid: string[] = [];
      const server = startFakeOpenRouter((input) => {
        const asked = JSON.stringify(input);
        const isDone = asked.includes('function_call_output');
        if (asked.includes('the task')) {
          return isDone
            ? []
            : [
                called(0, 'pay'),
              ];
        }
        return isDone
          ? []
          : [
              called(0, 'pay'),
              called(1, 'delegate'),
            ];
      });
      servers.push(server);
      const kept = storageOf(storage);
      assert(kept);
      const link = faulty(kept, 'is the last of its host');
      const host = (name: string, adapter = kept): AgentHarness =>
        new AgentHarness({
          name: 'pays',
          params: {},
          agentGraph: agent,
          tools: [
            tool({
              name: 'pay',
              description: 'Pay it.',
              input: z.object({}),
              output: z.string(),
              durable: true,
              execute: async () => {
                paid.push(name);
                return name === 'first' ? new Promise<string>(() => undefined) : 'paid';
              },
            }),
            tool({
              name: 'delegate',
              description: 'Have a child do it.',
              input: z.object({}),
              output: z.string(),
              execute: async (_args, { harness, ctx }: ToolExecutionContext) =>
                harness.run(child, 'the task', ctx),
            }),
          ],
          callModelDefaults: {
            provider: 'openrouter',
            apiKey: 'sk-test',
            baseUrl: server.baseUrl,
          },
          environment: {
            storage: {
              adapter,
              park: {
                graceMs: 0,
                autoWake: false,
              },
            },
          },
        });
      const send = (harness: AgentHarness) =>
        harness.execute('go', {
          ...THREAD,
          messageId: 'm-1',
        });
      await send(host('first', link.storage));
      expect(await sees(() => paid.length === 1)).toBe(true);
      link.die();
      await leaseElsewhere(kept, 0);
      const next = host('next');
      await send(next);
      // Only the call that had begun is for a person to say what came of it.
      expect(await sees(() => paid.length === 2)).toBe(true);
      await next.waitForIdle();
      expect(
        (await next.pending(THREAD)).map(({ callId, reason }) => [
          callId,
          reason,
        ]),
      ).toEqual([
        [
          'call_0',
          'outcome',
        ],
      ]);
      expect(paid).toEqual([
        'first',
        'next',
      ]);
    });
  }
});
