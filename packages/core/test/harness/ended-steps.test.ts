/**
 * What a step of this run did is its own, however the step ended: a later one of the same code does
 * not ask about it. What a run did before it parked is not done again when the turn comes back.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import type { Context, ContextData, Step } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { z } from 'zod';
import { spawn } from '../../src/builders/spawn-builder';
import { invokeTool, runCode, step } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import {
  createInMemoryConnection,
  inMemoryRefusal,
} from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import { quickLooks, storageOf, THREAD } from './_worker';

type Flow = Step<ContextData, string, string>;
/** Pays `to`. An operation has a key. */
type Act = (to: string, key?: string) => string;

const KINDS = [
  'tool',
  'once operation',
  'operation with effects',
] as const;
type Kind = (typeof KINDS)[number];

/** What is around the action. */
const AROUND = [
  'nothing',
  'a step',
  'a step of a step',
  'a child',
] as const;
type Around = (typeof AROUND)[number];

const STORAGES = [
  'none',
  'swap',
  'plain',
] as const;

let warn: ReturnType<typeof spyOn>;
beforeEach(() => {
  warn = spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
});
quickLooks();

/** A step that pays `to`. */
function pays(kind: Kind, to: string, act: Act): Flow {
  if (kind !== 'tool') {
    return frameworkCast<Flow>(
      step.call({
        id: 'pays',
        connection: 'bank',
        op: 'pays',
        args: {
          to,
        },
      }),
    );
  }
  return frameworkCast<Flow>(
    invokeTool({
      id: 'pays',
      args: {
        to,
      },
      tool: tool({
        name: 'pays',
        description: 'pays',
        input: z.object({
          to: z.string(),
        }),
        output: z.string(),
        durable: true,
        execute: async () => act(to),
      }),
    }),
  );
}

/** `flow` in what is around it. `then` comes after it in the innermost step around it. */
function within(around: Around, flow: Flow, then: () => void = () => undefined): Flow {
  if (around === 'nothing') {
    return flow;
  }
  const holds = (inner: Flow, after?: () => void): Flow =>
    runCode<ContextData, string, string>({
      id: 'holds',
      execute: async (input, ctx) => {
        const result = await ctx.harness.run(inner, input, ctx);
        after?.();
        return result;
      },
    });
  if (around === 'a step') {
    return holds(flow, then);
  }
  if (around === 'a step of a step') {
    return holds(holds(flow), then);
  }
  return spawn<ContextData, string, string>({
    id: 'child',
    child: holds(flow, then),
  });
}

function hostOf({
  kind,
  act,
  storage,
  code,
}: {
  kind: Kind;
  act: Act;
  storage: (typeof STORAGES)[number];
  code: (ctx: Context<ContextData>) => Promise<string>;
}): AgentHarness {
  const kept = storageOf(storage);
  return new AgentHarness({
    name: 'ended',
    params: {},
    connections: {
      bank: {
        provider: createInMemoryConnection({
          instance: 'fixed',
          operations: {
            pays: {
              ...(kind === 'once operation'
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
                      to: z.string(),
                    })
                    .parse(args).to,
                  idempotencyKey,
                ),
            },
          },
        }),
      },
    },
    agentGraph: runCode<ContextData, string, string>({
      id: 'code',
      execute: (_input, ctx) => code(ctx),
    }),
    environment: kept && {
      storage: {
        adapter: kept,
        park: {
          graceMs: 0,
          autoWake: true,
        },
      },
    },
  });
}

const ANSWERS = {
  allow: {
    action: 'allow',
  },
  output: {
    output: 'said',
  },
  deny: {
    action: 'deny',
  },
} as const;
type Answer = keyof typeof ANSWERS;

/** Runs a turn to its end. What is asked is noted and allowed, but for what became of a call: `answer`. */
async function run(
  host: AgentHarness,
  answer: Answer = 'allow',
): Promise<{
  asked: string[];
  end: string;
}> {
  const asked: string[] = [];
  await host.execute('go', {
    ...THREAD,
    messageId: 'm-1',
  });
  let end = '';
  // Else it would listen on for ever, on the clock of the tests that follow.
  let isOver = false;
  const listens = (): void => {
    host.getAgentResponse(THREAD).then(
      ({ text }) => {
        end = text;
        if (!end && !isOver) {
          setTimeout(listens, 2);
        }
      },
      (error: unknown) => {
        end = String(error);
      },
    );
  };
  listens();
  const last = Date.now() + 3e3;
  while (!end && Date.now() < last) {
    if ((await host.pending(THREAD)).length > 0) {
      // Long enough for the turn to park.
      await Bun.sleep(15);
    }
    for (const { callId, questionId, argsHash, name, reason } of await host.pending(THREAD)) {
      asked.push(`${reason} ${name}`);
      await host.execute(
        {
          type: 'noetic:decision',
          callId,
          questionId,
          argsHash,
          ...ANSWERS[reason === 'outcome' ? answer : 'allow'],
        },
        THREAD,
      );
    }
    await Bun.sleep(1);
  }
  isOver = true;
  await host.close();
  return {
    asked,
    end: end || 'open',
  };
}

const asksNext = async (ctx: Context<ContextData>, input = 'next'): Promise<void> => {
  await ctx.harness.run(
    invokeTool({
      id: 'asks',
      args: {},
      tool: tool({
        name: 'asks',
        description: 'asks',
        input: z.object({}),
        output: z.string(),
        needsApproval: true,
        execute: async () => 'yes',
      }),
    }),
    input,
    ctx,
  );
};

const cells = KINDS.flatMap((kind) =>
  AROUND.flatMap((around) =>
    STORAGES.map((storage) => ({
      kind,
      around,
      storage,
    })),
  ),
);

describe('a step that failed', () => {
  const PEOPLE = [
    'p0',
    'p1',
    'p2',
    'p3',
    'p4',
  ];
  /** Fails for one of `PEOPLE`: in the payment, or once that is done. */
  const fails = cells.flatMap((cell) =>
    [
      'in it',
      'refused',
      'after it',
    ].flatMap((where) =>
      where === 'after it' && cell.around === 'nothing'
        ? []
        : [
            false,
            true,
          ].map((parks) => ({
            ...cell,
            where,
            parks,
          })),
    ),
  );

  it.each(
    fails,
  )('leaves the others alone: $kind in $around, storage $storage, fails $where, parks $parks', async ({
    kind,
    around,
    storage,
    where,
    parks,
  }) => {
    const paid: string[] = [];
    const act = (to: string): string => {
      if (to === 'p1' && where === 'refused') {
        throw inMemoryRefusal('not_found', 'no such person');
      }
      if (to === 'p1' && where === 'in it') {
        throw kind === 'tool'
          ? new Error('timed out')
          : inMemoryRefusal('unavailable', 'timed out');
      }
      paid.push(to);
      return `paid ${to}`;
    };
    const host = hostOf({
      kind,
      storage,
      act,
      code: async (ctx) => {
        const all: string[] = [];
        for (const to of PEOPLE) {
          const flow = within(around, pays(kind, to, act), () => {
            if (to === 'p1' && where === 'after it') {
              throw new Error('mail not sent');
            }
          });
          all.push(await ctx.harness.run(flow, to, ctx).catch(() => 'failed'));
          if (parks && to === 'p2') {
            await asksNext(ctx);
          }
        }
        return all.join();
      },
    });
    const { asked, end } = await run(host);
    expect({
      asked: asked.filter((one) => !one.endsWith('asks')),
      end,
    }).toEqual({
      asked: [],
      end: 'paid p0,failed,paid p2,paid p3,paid p4',
    });
    const once = [
      'p0',
      'p2',
      'p3',
      'p4',
    ];
    expect(paid.filter((to) => to !== 'p1')).toEqual(once);
  });
});

describe('a turn that parks and comes back', () => {
  it.each(
    // On the others a turn does not park.
    cells.filter(({ storage }) => storage === 'swap'),
  )('does not pay again with a time in the input: $kind in $around, storage $storage', async ({
    kind,
    around,
    storage,
  }) => {
    let time = 0;
    const paid: string[] = [];
    const keys: string[] = [];
    const act: Act = (to, key = '') => {
      paid.push(to);
      keys.push(key);
      return `paid ${to}`;
    };
    const { asked, end } = await run(
      hostOf({
        kind,
        act,
        storage,
        code: async (ctx) => {
          time += 1;
          const result = await ctx.harness.run(
            within(around, pays(kind, 'ann', act)),
            `at ${time}`,
            ctx,
          );
          await asksNext(ctx);
          return result;
        },
      }),
    );
    const outcomes = asked.filter((one) => one === 'outcome pays').length;
    expect(time).toBeGreaterThan(1);
    // It has its result by its call, or is sent again with the same key.
    expect({
      outcomes,
      end,
      paid: new Set(keys).size,
      sent: kind === 'once operation' ? 1 : paid.length,
    }).toEqual({
      outcomes: 0,
      end: 'paid ann',
      paid: 1,
      sent: 1,
    });
  });
});

/**
 * A step pays, fails after that, and its code goes on: with another try at the same payment, or with
 * another one. What tells them apart is the call, whatever the steps are given.
 */
describe('a step after one that paid and failed', () => {
  const all = KINDS.flatMap((kind) =>
    AROUND.filter((around) => around !== 'nothing').flatMap((around) =>
      [
        'same',
        'other',
        'new each time',
      ].flatMap((input) =>
        [
          'same',
          'other',
        ].flatMap((call) =>
          [
            0,
            1,
            2,
          ].flatMap((resumes) =>
            (kind === 'tool'
              ? ([
                  'allow',
                  'output',
                  'deny',
                ] as const)
              : ([
                  'allow',
                ] as const)
            ).map((answer) => ({
              kind,
              around,
              input,
              call,
              resumes,
              answer,
            })),
          ),
        ),
      ),
    ),
  );

  it.each(
    all,
  )('is known by its call: $kind in $around, $input input, $call call, $resumes resumes, $answer', async ({
    kind,
    around,
    input,
    call,
    resumes,
    answer,
  }) => {
    let runs = 0;
    const paid: string[] = [];
    const keys = new Map<string, Set<string>>();
    const act: Act = (to, key = '') => {
      const known = keys.get(to) ?? new Set();
      if (kind !== 'once operation' || !known.has(key)) {
        paid.push(to);
      }
      keys.set(to, known.add(key));
      return `paid ${to}`;
    };
    const second = call === 'same' ? 'ann' : 'bob';
    const { asked, end } = await run(
      hostOf({
        kind,
        act,
        storage: 'swap',
        code: async (ctx) => {
          runs += 1;
          const at = input === 'new each time' ? ` at ${runs}` : '';
          const pay = (to: string, given: string, then?: () => void): Promise<string> =>
            ctx.harness
              .run(within(around, pays(kind, to, act), then), given, ctx)
              .catch((error: unknown) => {
                const text = JSON.stringify(error) + String(error);
                if (/cancelled/.test(text)) {
                  // The turn parks.
                  throw error;
                }
                return /unknown|denied|stuck/.exec(text)?.[0] ?? 'failed';
              });
          const results = [
            await pay('ann', `go${at}`, () => {
              throw new Error('mail not sent');
            }),
            await pay(second, input === 'other' ? 'again' : `go${at}`),
          ];
          for (let one = 0; one < resumes; one += 1) {
            await asksNext(ctx, `next ${one}`);
          }
          return results.join();
        },
      }),
      answer,
    );
    const outcomes = asked.filter((one) => one === 'outcome pays').length;
    const count = (to: string): number => paid.filter((one) => one === to).length;
    // Nothing twice unasked, whatever changes.
    const repeats = Math.max(0, count('ann') - 1) + Math.max(0, count('bob') - 1);
    expect(repeats).toBeLessThanOrEqual(answer === 'allow' ? outcomes : 0);
    expect(end).not.toBe('open');
    if (call === 'other') {
      // No result of another call.
      expect(end.split(',')[1]).not.toContain('ann');
    }
    if (input === 'new each time' && resumes > 0) {
      return;
    }
    if (call === 'other') {
      expect({
        asked: outcomes,
        end,
        paid,
      }).toEqual({
        asked: 0,
        end: 'failed,paid bob',
        paid: [
          'ann',
          'bob',
        ],
      });
      return;
    }
    const given = {
      allow: 'paid ann',
      output: 'said',
      deny: 'denied',
    }[answer];
    const expected = {
      tool: {
        asked: 1,
        end: given,
        paid: answer === 'allow' ? 2 : 1,
      },
      'once operation': {
        asked: 0,
        end: 'paid ann',
        paid: 1,
      },
      'operation with effects': {
        asked: 0,
        end: 'unknown',
        paid: 1,
      },
    }[kind];
    expect({
      asked: outcomes,
      end: end.split(',')[1],
      paid: count('ann'),
    }).toEqual(expected);
  });
});
