/**
 * What a person says about a call that a connection's policy has them approve is for that call: they are
 * asked once, and it is made once or not at all, also when another host than the one that asked goes on
 * (spec 08 § Held tool calls).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { Context, ContextData, Step, ToolExecutionContext } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { inParallel } from '../../src/builders/control-flow-builders';
import { loop } from '../../src/builders/loop-builder';
import { invokeTool, runCode } from '../../src/builders/step-builders';
import { createInMemoryConnection } from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import { storageOf, THREAD } from './_worker';

type Ctx = Context<ContextData>;

const open: AgentHarness[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((host) => host.close()));
});

async function until(what: string, isSo: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 1000; i += 1) {
    if (await isSo()) {
      return;
    }
    await Bun.sleep(2);
  }
  throw new Error(`it did not come to that: ${what}`);
}

const BANK = 'bank';
/** The ways a step can say what it calls. */
const FORMS = {
  'by name': (to: string) => ({
    connection: BANK,
    args: {
      to,
    },
  }),
  'by a function for its connection': (to: string) => ({
    connection: () => BANK,
    args: {
      to,
    },
  }),
  'by a function for its arguments': (to: string) => ({
    connection: BANK,
    args: () => ({
      to,
    }),
  }),
};

const payStep = (to: string, form: keyof typeof FORMS = 'by name') =>
  frameworkCast<Step<ContextData, string, string>>({
    kind: 'call',
    id: 'pay',
    op: 'pay',
    ...FORMS[form](to),
  });

const root = (execute: (ctx: Ctx) => Promise<unknown>) =>
  runCode<ContextData, string, string>({
    id: 'root',
    execute: async (_input, ctx) => JSON.stringify(await execute(ctx)),
  });

/** Pays each of `payees` in code, all at once, whatever comes of the others. */
const together = (payees: ReadonlyArray<string>, form?: keyof typeof FORMS) =>
  root((ctx) =>
    Promise.all(
      payees.map((to) => ctx.harness.run(payStep(to, form), 'x', ctx).catch(() => 'refused')),
    ),
  );

const payTool = (ctx: Ctx) =>
  ctx.unifiedTools?.find(({ name }) => name === `${BANK}_pay`) ?? assert.fail();

/** A step of a flow whose code pays `to`. */
const paying = (id: string, to: () => string) =>
  runCode<ContextData, string, string>({
    id,
    execute: (_input, ctx) => ctx.harness.run(payStep(to()), 'x', ctx).catch(() => 'refused'),
  });

interface CodePath {
  readonly payees: ReadonlyArray<string>;
  readonly graph: () => Step<ContextData, string, string>;
}

const PATHS: Record<string, CodePath> = {
  'step.call as the root': {
    payees: [
      'ann',
    ],
    graph: () => payStep('ann'),
  },
  'step.call by ctx.harness.run': {
    payees: [
      'ann',
    ],
    graph: () => root((ctx) => ctx.harness.run(payStep('ann'), 'x', ctx)),
  },
  'step.call in code on parallel paths': {
    payees: [
      'ann',
      'bob',
    ],
    graph: () =>
      inParallel<ContextData, string, string>({
        id: 'paths',
        mode: 'all',
        paths: [
          paying('one', () => 'ann'),
          paying('two', () => 'bob'),
        ],
        merge: (results) => results.join(),
      }),
  },
  'step.call in code in a loop': {
    payees: [
      'ann',
      'bob',
    ],
    graph: () =>
      loop<ContextData, string, string>({
        id: 'rounds',
        steps: [
          runCode<ContextData, string, string>({
            id: 'round',
            execute: async (input, ctx) => {
              const to = input === 'ann' ? 'bob' : 'ann';
              await ctx.harness.run(payStep(to), 'x', ctx).catch(() => 'refused');
              return to;
            },
          }),
        ],
        until: ({ lastOutput }) => ({
          stop: lastOutput === 'bob',
        }),
      }),
  },
  'tool.execute()': {
    payees: [
      'ann',
    ],
    graph: () =>
      root(async (ctx) =>
        payTool(ctx).execute(
          {
            to: 'ann',
          },
          frameworkCast<ToolExecutionContext>({
            ctx,
            harness: ctx.harness,
          }),
        ),
      ),
  },
  'invokeTool of the tool of a connection': {
    payees: [
      'ann',
    ],
    graph: () =>
      root(async (ctx) =>
        ctx.harness.run(
          invokeTool({
            id: 'pay',
            tool: payTool(ctx),
            args: {
              to: 'ann',
            },
          }),
          {},
          ctx,
        ),
      ),
  },
};

type Kind = 'plain' | 'swap' | 'guarded';
const KINDS = [
  'plain',
  'swap',
  'guarded',
] as const;
type Said = 'allow' | 'deny' | 'guide' | 'output';

/** Hosts that share a storage and a bank. */
class Payments {
  readonly paid: string[] = [];
  private readonly storage;

  constructor(private readonly kind: Kind) {
    this.storage = storageOf(kind);
  }

  host(agentGraph: Step<ContextData, string, string>): AgentHarness {
    const host = new AgentHarness({
      name: 'payments',
      params: {},
      agentGraph,
      connections: {
        [BANK]: {
          provider: createInMemoryConnection({
            instance: 'same',
            operations: {
              pay: {
                inputSchema: {
                  type: 'object',
                },
                run: async (args) => {
                  this.paid.push(
                    frameworkCast<{
                      to: string;
                    }>(args).to,
                  );
                  return 'paid';
                },
              },
            },
          }),
          policy: {
            approve: [
              'pay',
            ],
          },
        },
      },
      environment: {
        storage: {
          adapter: this.storage,
          park: {
            graceMs: 0,
            autoWake: false,
          },
        },
      },
    });
    open.push(host);
    return host;
  }

  /** The turn stops at `count` questions with the host `first`, which closes. */
  async stopsAt(first: AgentHarness, count: number): Promise<void> {
    await this.asks(first, count);
    await first.close();
  }

  async asks(host: AgentHarness, count: number): Promise<void> {
    await host.execute('go', THREAD);
    await until('its questions', async () => (await host.pending(THREAD)).length === count);
    if (this.kind !== 'plain') {
      await host.waitForIdle();
    }
  }

  async isOver(): Promise<boolean> {
    const record = await this.storage.get<{
      turn?: {
        stopped?: unknown;
      };
    }>(`session:${THREAD.threadId}`);
    return record?.turn === undefined || record.turn.stopped !== undefined;
  }
}

/** Gives the answer to the question about paying `to`. */
async function answer(host: AgentHarness, to: string, said: Said): Promise<void> {
  const held = (await host.pending(THREAD)).find(({ args }) =>
    Bun.deepEquals(args, {
      to,
    }),
  );
  assert(held);
  await host.execute(
    {
      type: 'noetic:decision',
      callId: held.callId,
      questionId: held.questionId,
      ...(said === 'output'
        ? {
            output: 'paid by hand',
          }
        : {
            action: said,
          }),
    },
    THREAD,
  );
}

const table = Object.keys(PATHS).flatMap((path) =>
  KINDS.flatMap((kind) =>
    (
      [
        'allow',
        'deny',
        'guide',
        'output',
      ] as const
    ).flatMap((said) =>
      (
        [
          'the same host',
          'another host',
        ] as const
      ).map((by) => ({
        path,
        kind,
        said,
        by,
      })),
    ),
  ),
);

describe('a call of a connection that a person has to approve', () => {
  it.each(table)('is asked about once: $path, $said, $kind, $by', async (row) => {
    const { payees, graph } = PATHS[row.path] ?? assert.fail();
    const payments = new Payments(row.kind);
    const first = payments.host(graph());
    const atOnce = row.path.endsWith('paths') ? payees.length : 1;
    if (row.by === 'another host') {
      await payments.stopsAt(first, atOnce);
    } else {
      await payments.asks(first, atOnce);
    }
    const host = row.by === 'another host' ? payments.host(graph()) : first;
    const asked: string[] = [];
    const answered = new Set<string | undefined>();
    while (!(await payments.isOver()) && asked.length <= payees.length) {
      const next = (await host.pending(THREAD)).find(({ questionId }) => !answered.has(questionId));
      if (!next) {
        await Bun.sleep(2);
        continue;
      }
      answered.add(next.questionId);
      const { to } = frameworkCast<{
        to: string;
      }>(next.args);
      asked.push(to);
      if (row.said === 'output') {
        // It asks whether to make the call. A result is no answer to that, and leaves the question.
        await expect(answer(host, to, 'output')).rejects.toThrow('waits for an approval');
      }
      void answer(host, to, row.said === 'output' ? 'allow' : row.said).catch(() => undefined);
    }
    await host.waitForIdle();
    expect(asked.sort()).toEqual([
      ...payees,
    ]);
    const isMade = row.said === 'allow' || row.said === 'output';
    expect(payments.paid.sort()).toEqual(
      isMade
        ? [
            ...payees,
          ]
        : [],
    );
  });

  const forms = KINDS.flatMap((kind) =>
    (
      [
        'by name',
        'by a function for its connection',
        'by a function for its arguments',
      ] as const
    ).map((form) => ({
      kind,
      form,
    })),
  );

  it.each(forms)('is made once it is allowed on another host: $kind, $form', async (row) => {
    const payments = new Payments(row.kind);
    const payees = [
      'ann',
    ];
    await payments.stopsAt(payments.host(together(payees, row.form)), 1);
    const next = payments.host(together(payees, row.form));
    void answer(next, 'ann', 'allow').catch(() => undefined);
    await until('its end', () => payments.isOver());
    await next.waitForIdle();
    expect(payments.paid).toEqual(payees);
  });

  it.each(
    KINDS.map((kind) => ({
      kind,
    })),
  )('has its own answer, though the calls come in another order: $kind', async ({ kind }) => {
    const payments = new Payments(kind);
    await payments.stopsAt(
      payments.host(
        together([
          'ann',
          'bob',
        ]),
      ),
      2,
    );
    const next = payments.host(
      together([
        'bob',
        'ann',
      ]),
    );
    void answer(next, 'ann', 'deny').catch(() => undefined);
    void answer(next, 'bob', 'allow').catch(() => undefined);
    await until('its end', () => payments.isOver());
    await next.waitForIdle();
    expect(await next.pending(THREAD)).toEqual([]);
    expect(payments.paid).toEqual([
      'bob',
    ]);
  });
});
