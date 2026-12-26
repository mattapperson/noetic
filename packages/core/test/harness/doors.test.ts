/**
 * Every way in which code acts through the harness, by what ended its turn before. Nothing starts any
 * more, whatever the code made of that, and the turn ends as it had to (spec 23a § Steps that a tool
 * runs).
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type {
  Context,
  ContextData,
  StorageAdapter,
  Tool,
  ToolExecutionContext,
} from '@noetic-tools/types';
import { frameworkCast, isNoeticError } from '@noetic-tools/types';
import { z } from 'zod';
import { channel } from '../../src/builders/channel-builder';
import { inParallel } from '../../src/builders/control-flow-builders';
import { spawn } from '../../src/builders/spawn-builder';
import { callModel, invokeTool, runCode, step } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { createInMemoryConnection } from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import { LOOKING } from '../../src/runtime/durable/parking';
import type { FakeOpenRouter } from '../_helpers';
import { startFakeOpenRouter } from '../_helpers';
import { gated, leaseElsewhere, storageOf, THREAD } from './_worker';

//#region Fixtures

type Ctx = Context<ContextData>;
type Kind = 'plain' | 'swap' | 'guarded';

const open: AgentHarness[] = [];
const servers: FakeOpenRouter[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((host) => host.close()));
  for (const server of servers.splice(0)) {
    server.stop();
  }
});

async function until(isSo: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 1000; i += 1) {
    if (await isSo()) {
      return;
    }
    await Bun.sleep(3);
  }
  throw new Error('it did not come to that');
}

const code = (id: string, execute: (ctx: Ctx) => Promise<string>) =>
  runCode<ContextData, string, string>({
    id,
    execute: (_input, ctx) => execute(ctx),
  });

const local = (name: string, execute: () => string, durable = false): Tool =>
  tool({
    name,
    description: name,
    durable,
    input: z.object({}),
    output: z.string(),
    execute: async () => execute(),
  });

const QUESTION = 'the question of the door';
const inbox = channel('inbox', {
  schema: z.string(),
  mode: 'queue',
});

/** What code does with a tool of the bank, itself. */
const operate = async (ctx: Ctx, op: 'pay' | 'note', args: object): Promise<string> => {
  const found = ctx.unifiedTools?.find(({ name }) => name === `bank_${op}`) ?? assert.fail();
  return String(
    await found.execute(
      args,
      frameworkCast<ToolExecutionContext>({
        ctx,
        harness: ctx.harness,
      }),
    ),
  );
};

/** The doors. Each says `began` once what is behind it runs; the bank, the model and `asked` do for the others. */
const DOORS: Record<string, (ctx: Ctx, began: () => string) => Promise<unknown>> = {
  'tool.execute() of a connection': (ctx) =>
    operate(ctx, 'note', {
      to: 'door',
    }),
  'step.call': (ctx) =>
    ctx.harness.run(
      step.call({
        id: 'door',
        connection: 'bank',
        op: 'note',
        args: {
          to: 'door',
        },
      }),
      '',
      ctx,
    ),
  invokeTool: (ctx, began) =>
    ctx.harness.run(
      invokeTool({
        id: 'door',
        tool: local('door', began),
      }),
      {},
      ctx,
    ),
  'a durable tool': (ctx, began) =>
    ctx.harness.run(
      invokeTool({
        id: 'door',
        tool: local('door', began, true),
      }),
      {},
      ctx,
    ),
  'a step': (ctx, began) =>
    ctx.harness.run(
      code('door', async () => began()),
      '',
      ctx,
    ),
  'a model step': (ctx) =>
    ctx.harness.run(
      callModel({
        id: 'door',
        model: 'test/model',
      }),
      QUESTION,
      ctx,
    ),
  'harness.callModel': (ctx) =>
    ctx.harness.callModel({
      model: 'test/model',
      items: [
        {
          type: 'message',
          id: 'q',
          role: 'user',
          status: 'completed',
          content: [
            {
              type: 'input_text',
              text: QUESTION,
            },
          ],
        },
      ],
      ctx,
    }),
  spawn: (ctx, began) =>
    ctx.harness.run(
      spawn({
        id: 'door',
        child: code('inner', async () => began()),
      }),
      '',
      ctx,
    ),
  detachedSpawn: async (ctx, began) => {
    const { harness } = ctx;
    assert(harness.detachedSpawn);
    const door = code('door', async () => began());
    return harness.detachedSpawn(door, '', ctx).await();
  },
  inParallel: (ctx, began) =>
    ctx.harness.run(
      inParallel({
        id: 'door',
        mode: 'all',
        paths: [
          code('inner', async () => began()),
        ],
        merge: (results: string[]) => results.join(),
      }),
      '',
      ctx,
    ),
  'harness.approve': (ctx) =>
    (ctx.harness.approve ?? assert.fail())({
      toolName: 'door',
      toolArgs: {},
      callId: 'door',
      ctx: frameworkCast<Context>(ctx),
    }),
  'a wait': (ctx) => ctx.recv(inbox),
};

/** What a row can do to the turn of its host. */
interface Scene {
  readonly host: AgentHarness;
  readonly storage: StorageAdapter;
  /** Has storage refuse the next write to a key with this in it. */
  refuse(part: string): void;
}

interface Ender {
  readonly on: ReadonlyArray<Kind>;
  /** It takes a first host that made Ann's payment and died. */
  readonly isAfterDeath?: true;
  /** What code does that comes to it. It rejects. */
  readonly work: (ctx: Ctx, scene: Scene) => Promise<unknown>;
  /** It waits for a step that runs beside it, so nothing of that is left once it has come. */
  readonly waitsForSteps?: true;
  /** What becomes of the turn. */
  readonly ends: 'stuck' | 'closed' | 'failed' | 'cut' | 'aborted' | 'elsewhere';
}

const pays = (ctx: Ctx, at = 1): Promise<string> =>
  operate(ctx, 'pay', {
    to: 'ann',
    at,
  });
const step1 = (ctx: Ctx): Promise<string> =>
  ctx.harness.run(
    code('before', async () => 'done'),
    '',
    ctx,
  );

const ENDERS: Record<string, Ender> = {
  'a changed payment': {
    on: [
      'plain',
      'swap',
    ],
    isAfterDeath: true,
    waitsForSteps: true,
    work: (ctx) => pays(ctx, 2),
    ends: 'stuck',
  },
  'close()': {
    on: [
      'plain',
      'swap',
    ],
    work: async (ctx, { host }) => {
      void host.close();
      await until(() => host.getConnectionStatus('bank').every(({ state }) => state === 'closed'));
      return pays(ctx);
    },
    ends: 'closed',
  },
  'a refused note': {
    on: [
      'plain',
    ],
    work: (ctx, { refuse }) => {
      refuse(':intent:');
      return pays(ctx);
    },
    ends: 'failed',
  },
  'a refused note under a lease': {
    on: [
      'swap',
    ],
    work: (ctx, { refuse }) => {
      refuse(':intent:');
      return pays(ctx);
    },
    ends: 'cut',
  },
  'a refused record': {
    on: [
      'swap',
    ],
    work: (ctx, { refuse }) => {
      refuse(':ledger:');
      return step1(ctx);
    },
    ends: 'cut',
  },
  'a lost lease': {
    on: [
      'swap',
      'guarded',
    ],
    work: async (ctx, { storage }) => {
      await leaseElsewhere(storage);
      return step1(ctx);
    },
    ends: 'elsewhere',
  },
  'abort()': {
    waitsForSteps: true,
    on: [
      'plain',
      'swap',
    ],
    work: async (ctx, { host }) => {
      void host.abort(THREAD);
      await until(() => ctx.aborted);
      return step1(ctx);
    },
    ends: 'aborted',
  },
};

/** Where the code is. */
const WHERE = {
  'a step': (body: (ctx: Ctx) => Promise<string>) => code('a', body),
  'a tool step': (body: (ctx: Ctx) => Promise<string>) =>
    invokeTool<ContextData, string, string>({
      id: 'a',
      tool: shopOf(body),
    }),
  "a model's tool": (body: (ctx: Ctx) => Promise<string>) =>
    callModel<ContextData, string, string>({
      id: 'a',
      model: 'test/model',
      tools: [
        shopOf(body),
      ],
    }),
};

const shopOf = (body: (ctx: Ctx) => Promise<string>) =>
  tool({
    name: 'shop',
    description: 'Shops',
    input: z.string(),
    output: z.string(),
    execute: (_input, { ctx }) => body(frameworkCast<Ctx>(ctx)),
  });

const text = (said: string) => ({
  type: 'message',
  id: 'm',
  role: 'assistant',
  status: 'completed',
  content: [
    {
      type: 'output_text',
      text: said,
      annotations: [],
    },
  ],
});

//#endregion

/** What goes on after it. */
const HOW = [
  /** The code, which catches it. */
  'the code',
  /** The code around the step that it came in, which catches it too. */
  'the code above',
  /** What the code does beside it, as the code itself fails. */
  'work beside it',
  /** The code of a step that was running beside it. */
  'a step beside it',
] as const;

interface Row {
  readonly ender: string;
  readonly kind: Kind;
  readonly where: keyof typeof WHERE;
  readonly how: (typeof HOW)[number];
}

/** What came of `door` once the turn of `row` had come to its end. */
async function goesThrough(door: string, { ender, kind, where, how }: Row) {
  const end = ENDERS[ender] ?? assert.fail();
  const enter = DOORS[door] ?? assert.fail();
  const started: string[] = [];
  const paid: string[] = [];
  const base = storageOf(kind);
  let refused: string | undefined;
  const storage = gated(base, (key, next) => {
    if (next !== undefined && refused !== undefined && key.includes(refused)) {
      throw new Error('the disk is full');
    }
  });
  const server = startFakeOpenRouter((input) => {
    const asked = JSON.stringify(input);
    if (asked.includes(QUESTION)) {
      started.push('model');
      return [
        text('hello'),
      ];
    }
    return asked.includes('function_call_output')
      ? [
          text('over'),
        ]
      : [
          {
            type: 'function_call',
            id: 'fc',
            call_id: 'call',
            name: 'shop',
            arguments: '"x"',
            status: 'completed',
          },
        ];
  });
  servers.push(server);
  let runs = 0;
  let came: string | undefined;
  const isSecond = (): boolean => runs === (end.isAfterDeath ? 2 : 1);
  const flow = WHERE[where](async (ctx) => {
    runs += 1;
    if (!isSecond()) {
      if (runs === 1) {
        const dies = async (from: Ctx): Promise<never> => {
          await pays(from);
          return new Promise(() => undefined);
        };
        await (how === 'the code above'
          ? ctx.harness.run(code('inner', dies), '', ctx)
          : dies(ctx));
      }
      return 'later';
    }
    const goesOn = async (from: Ctx): Promise<string> => {
      came = await Promise.race([
        enter(from, () => {
          started.push('code');
          return 'began';
        }).then(
          () => 'went through',
          () => 'refused',
        ),
        Bun.sleep(400).then(() => 'hangs'),
      ]);
      return came;
    };
    const work = (from: Ctx): Promise<unknown> =>
      end.work(from, {
        host,
        storage: base,
        refuse: (part) => {
          refused = part;
        },
      });
    const above = code('inner', async (own) => {
      await work(own).catch(() => undefined);
      return 'caught';
    });
    const over = Promise.withResolvers<void>();
    const beside = code('side', async (own) => {
      await over.promise;
      return goesOn(own);
    });
    const ways: Record<Row['how'], () => Promise<unknown>> = {
      'the code': async () => {
        await work(ctx).catch(() => undefined);
        return goesOn(ctx);
      },
      'the code above': async () => {
        await ctx.harness.run(above, '', ctx).catch(() => undefined);
        return goesOn(ctx);
      },
      'work beside it': () => {
        const failing = work(ctx);
        void failing.catch(() => goesOn(ctx));
        return failing;
      },
      'a step beside it': async () => {
        const side = ctx.harness.run(beside, '', ctx);
        await work(ctx).catch(() => undefined);
        over.resolve();
        return side.catch(() => undefined);
      },
    };
    await ways[how]();
    return 'all is well';
  });
  const hostOn = (adapter: StorageAdapter): AgentHarness => {
    const made = new AgentHarness({
      name: 'doors',
      params: {},
      agentGraph: flow,
      connections: {
        bank: createInMemoryConnection({
          name: 'bank',
          instance: 'fixed',
          operations: {
            pay: {
              once: true,
              inputSchema: {
                type: 'object',
              },
              run: async () => {
                paid.push('ann');
                return 'paid';
              },
            },
            note: {
              inputSchema: {
                type: 'object',
              },
              run: async () => {
                started.push('bank');
                return 'noted';
              },
            },
          },
        }),
      },
      callModelDefaults: {
        provider: 'openrouter',
        apiKey: 'sk-test',
        baseUrl: server.baseUrl,
      },
      environment: {
        storage: {
          adapter,
          park: {
            graceMs: 6e4,
            autoWake: false,
          },
        },
      },
    });
    open.push(made);
    return made;
  };
  let host = hostOn(storage);
  await host.execute('go', THREAD);
  if (end.isAfterDeath) {
    await until(() => paid.length === 1);
    await Bun.sleep(20);
    const left = storageOf(kind);
    for (const key of await base.list('')) {
      if (!key.includes('lease')) {
        await left.set(key, structuredClone(await base.get(key)));
      }
    }
    host = hostOn(left);
    void host.wake(THREAD).catch(() => undefined);
  }
  const said = await host.getAgentResponse(THREAD).then(
    ({ text: answer, cut }) => (cut ? `cut: ${cut.reason}` : `text: ${answer}`),
    (error: unknown) => (isNoeticError(error) ? error.noeticError.kind : String(error)),
  );
  await until(() => came !== undefined);
  refused = undefined;
  await Bun.sleep(10);
  return {
    door,
    came,
    started,
    asked: (await host.pending(THREAD)).length,
    paid: paid.length,
    said,
    stuck: (await host.listStuckRuns()).length,
  };
}

const SAID: Record<Ender['ends'], string> = {
  stuck: 'turn_stuck',
  closed: 'connection_unavailable',
  failed: 'ledger_write_failed',
  cut: 'cut: ledger_write_failed',
  aborted: 'cancelled',
  elsewhere: 'cut: lease_lost',
};

const rows = Object.entries(ENDERS).flatMap(([ender, { on, waitsForSteps }]) =>
  on.flatMap((kind) =>
    (
      [
        'a step',
        'a tool step',
        "a model's tool",
      ] as const
    ).flatMap((where) =>
      HOW.filter((how) => !waitsForSteps || how !== 'a step beside it').map((how) => ({
        ender,
        kind,
        where,
        how,
      })),
    ),
  ),
);

describe('code whose turn has ended', () => {
  it.each(rows)('starts nothing, and the turn ends as it had to: %j', async (row) => {
    const { ends, isAfterDeath } = ENDERS[row.ender] ?? assert.fail();
    const doors = Object.keys(DOORS);
    expect(await Promise.all(doors.map((door) => goesThrough(door, row)))).toEqual(
      doors.map((door) => ({
        door,
        came: 'refused',
        started: [],
        asked: 0,
        paid: isAfterDeath ? 1 : 0,
        said: SAID[ends],
        stuck: ends === 'stuck' ? 1 : 0,
      })),
    );
  });
});

describe('a call beside the path that ended the turn', () => {
  /** What the call is doing when its path is stopped, and what it makes of that. */
  const BESIDE = [
    'its code fails',
    'its code catches it',
    'its approver refuses',
  ] as const;
  // A payment waits so long for a path beside it that still works.
  const { movingMs } = LOOKING;
  beforeEach(() => {
    LOOKING.movingMs = 200;
  });
  afterEach(() => {
    LOOKING.movingMs = movingMs;
  });

  it.each(BESIDE)('has no result, and runs again when the turn goes on (%s)', async (how) => {
    const base = storageOf('swap');
    const paid: unknown[] = [];
    const heard: string[] = [];
    const server = startFakeOpenRouter((input) => {
      const asked = JSON.stringify(input);
      if (!asked.includes('function_call_output')) {
        return [
          {
            type: 'function_call',
            id: 'fc',
            call_id: 'call',
            name: 'shop',
            arguments: '"x"',
            status: 'completed',
          },
        ];
      }
      heard.push(asked);
      return [
        text('over'),
      ];
    });
    servers.push(server);
    const life = {
      isFirst: true,
      at: 1,
    };
    const isStopped = async (ctx: Context): Promise<void> => {
      await until(() => ctx.aborted);
    };
    const shop = shopOf(async (ctx) => {
      if (!life.isFirst && life.at === 2 && how !== 'its approver refuses') {
        await isStopped(ctx);
        const over = step1(ctx);
        return how === 'its code fails' ? over : over.catch(() => 'given up');
      }
      return 'bought';
    });
    const flow = inParallel<ContextData, string, string>({
      id: 'both',
      mode: 'all',
      paths: [
        callModel<ContextData, string, string>({
          id: 'asks',
          model: 'test/model',
          tools: [
            {
              ...shop,
              needsApproval: true,
            },
          ],
        }),
        code('pays', async (ctx) => {
          if (life.isFirst) {
            await pays(ctx);
            return new Promise(() => undefined);
          }
          return pays(ctx, life.at);
        }),
      ],
      merge: (results: string[]) => results.join(),
    });
    const hostOn = (adapter: StorageAdapter): AgentHarness => {
      const made = new AgentHarness({
        name: 'beside',
        params: {},
        agentGraph: flow,
        approveToolCall: async ({ toolName, ctx }) => {
          if (toolName !== 'shop') {
            return {
              action: 'allow',
            };
          }
          if (life.isFirst) {
            // The first host dies before the call begins.
            return new Promise(() => undefined);
          }
          if (life.at === 2 && how === 'its approver refuses') {
            await isStopped(ctx);
            return {
              action: 'deny',
              reason: 'nobody answered',
            };
          }
          return {
            action: 'allow',
          };
        },
        connections: {
          bank: createInMemoryConnection({
            name: 'bank',
            instance: 'fixed',
            operations: {
              pay: {
                once: true,
                inputSchema: {
                  type: 'object',
                },
                run: async (args) => {
                  paid.push(args);
                  return 'paid';
                },
              },
            },
          }),
        },
        callModelDefaults: {
          provider: 'openrouter',
          apiKey: 'sk-test',
          baseUrl: server.baseUrl,
        },
        environment: {
          storage: {
            adapter,
            park: {
              graceMs: 6e4,
              autoWake: false,
            },
          },
        },
      });
      open.push(made);
      return made;
    };
    await hostOn(base).execute('go', THREAD);
    await until(() => paid.length === 1);
    await Bun.sleep(30);
    const left = storageOf('swap');
    for (const key of await base.list('')) {
      if (!key.includes('lease')) {
        await left.set(key, structuredClone(await base.get(key)));
      }
    }
    life.isFirst = false;
    life.at = 2;
    const host = hostOn(left);
    void host.wake(THREAD).catch(() => undefined);
    const said = await host.getAgentResponse(THREAD).then(
      () => 'ended well',
      (error: unknown) => (isNoeticError(error) ? error.noeticError.kind : String(error)),
    );
    expect(said).toBe('turn_stuck');
    expect(heard).toEqual([]);
    life.at = 1;
    await host.execute(
      {
        type: 'noetic:decision',
        action: 'continue',
      },
      THREAD,
    );
    await until(() => heard.length > 0);
    expect(heard.join()).toContain('bought');
  });
});

describe('a model that code asked before its turn ended', () => {
  it('has none of its calls run once that has ended it', async () => {
    const ended = Promise.withResolvers<void>();
    const isAsked = Promise.withResolvers<void>();
    const did: string[] = [];
    let isRefusing = false;
    const server = startFakeOpenRouter((input) =>
      JSON.stringify(input).includes('function_call_output')
        ? [
            text('over'),
          ]
        : [
            {
              type: 'function_call',
              id: 'fc',
              call_id: 'call',
              name: 'late',
              arguments: '{}',
              status: 'completed',
            },
          ],
    );
    servers.push(server);
    const late = {
      ...local('late', () => {
        did.push('late');
        return 'done';
      }),
      needsApproval: true,
    };
    const host = new AgentHarness({
      name: 'late',
      params: {},
      agentGraph: code('a', async (ctx) => {
        const asks = ctx.harness.callModel({
          model: 'test/model',
          items: [
            {
              type: 'message',
              id: 'q',
              role: 'user',
              status: 'completed',
              content: [
                {
                  type: 'input_text',
                  text: 'x',
                },
              ],
            },
          ],
          tools: [
            late,
          ],
          ctx,
        });
        await isAsked.promise;
        isRefusing = true;
        await pays(ctx).catch(() => undefined);
        ended.resolve();
        await asks.catch(() => undefined);
        return 'all is well';
      }),
      approveToolCall: async () => {
        isAsked.resolve();
        await ended.promise;
        return {
          action: 'allow',
        };
      },
      connections: {
        bank: createInMemoryConnection({
          name: 'bank',
          operations: {
            pay: {
              once: true,
              inputSchema: {
                type: 'object',
              },
              run: async () => 'paid',
            },
          },
        }),
      },
      callModelDefaults: {
        provider: 'openrouter',
        apiKey: 'sk-test',
        baseUrl: server.baseUrl,
      },
      environment: {
        storage: {
          adapter: gated(storageOf('plain'), (key, next) => {
            if (next !== undefined && isRefusing && key.includes(':intent:')) {
              throw new Error('the disk is full');
            }
          }),
        },
      },
    });
    open.push(host);
    await host.execute('go', THREAD);
    const error = await host.getAgentResponse(THREAD).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(isNoeticError(error) && error.noeticError.kind).toBe('ledger_write_failed');
    expect(did).toEqual([]);
  });
});
