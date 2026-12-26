/**
 * Code that comes back makes a call with new arguments, and one that it made before does not come
 * back (spec 23a § Actions that no step came to). It may be the same one, which nobody can tell: the
 * turn stops before the call. Code that only starts its steps in another way goes on, and the wait that this
 * takes ends whatever else goes on.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import assert from 'node:assert';
import type {
  Context,
  ContextData,
  HeldCallHandler,
  Step,
  StorageAdapter,
} from '@noetic-tools/types';
import { frameworkCast, isNoeticError } from '@noetic-tools/types';
import { z } from 'zod';
import { inParallel } from '../../src/builders/control-flow-builders';
import { spawn } from '../../src/builders/spawn-builder';
import { callModel, invokeTool, runCode, step } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { createInMemoryConnection } from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import { RULE } from '../../src/runtime/durable/left-actions';
import { Parking } from '../../src/runtime/durable/parking';
import { startFakeOpenRouter } from '../_helpers';
import { INDEPENDENT, scriptedVerifier } from '../verify/_helpers';
import { faulty, gated, leaseElsewhere, quickLooks, storageOf, THREAD } from './_worker';

type Flow = Step<ContextData, unknown, string>;
type Ctx = Context<ContextData>;
interface Payment {
  readonly to: string;
  readonly at?: number;
}
type Act = (payment: Payment, key?: string) => Promise<string>;

const PaymentSchema = z.object({
  to: z.string(),
  at: z.number().optional(),
});
const never = (): Promise<never> => new Promise(() => undefined);

const KINDS = [
  'tool',
  'operation',
] as const;
type Kind = (typeof KINDS)[number];

let warn: ReturnType<typeof spyOn>;
beforeEach(() => {
  warn = spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
});
quickLooks(100);

/** A step whose arguments are its input. */
function pays(kind: Kind, act: Act): Flow {
  return frameworkCast<Flow>(
    kind === 'tool'
      ? invokeTool({
          id: 'pays',
          tool: tool({
            name: 'pays',
            description: 'pays',
            input: PaymentSchema,
            output: z.string(),
            durable: true,
            execute: (payment) => act(payment),
          }),
        })
      : step.call({
          id: 'pays',
          connection: 'bank',
          op: 'pays',
          args: (input: unknown) => PaymentSchema.parse(input),
        }),
  );
}

interface Host {
  /** None: a run that keeps nothing. */
  readonly storage?: StorageAdapter;
  readonly act: Act;
  readonly code: (ctx: Ctx) => Promise<string>;
  readonly graceMs?: number;
  readonly version?: string;
  /** Resolves once a live approver allows a payment. */
  readonly approves?: (payment: Payment) => Promise<void>;
  /** Where the model is that the code calls. */
  readonly model?: string;
  readonly onHeld?: HeldCallHandler;
}

function hostOf({
  storage,
  act,
  code,
  graceMs = 0,
  version,
  approves,
  model,
  onHeld,
}: Host): AgentHarness {
  return new AgentHarness({
    name: 'again',
    version,
    onHeld,
    ...(approves && {
      approveToolCall: async ({ toolArgs }) => {
        await approves(PaymentSchema.parse(toolArgs));
        return {
          action: 'allow',
        };
      },
    }),
    ...(model !== undefined && {
      callModelDefaults: {
        provider: 'openrouter',
        apiKey: 'sk-test',
        baseUrl: model,
      },
    }),
    params: {},
    verification: scriptedVerifier(),
    connections: {
      bank: {
        provider: createInMemoryConnection({
          instance: 'fixed',
          senses: {
            net: INDEPENDENT,
          },
          operations: {
            looks: {
              run: () => null,
            },
            notes: {
              once: true,
              effects: true,
              run: () => null,
            },
            pays: {
              once: true,
              effects: true,
              run: (args, { idempotencyKey }) => act(PaymentSchema.parse(args), idempotencyKey),
            },
          },
        }),
      },
    },
    agentGraph: runCode<ContextData, string, string>({
      id: 'code',
      execute: (_input, ctx) => code(ctx),
    }),
    environment: storage && {
      storage: {
        adapter: storage,
        park: {
          graceMs,
          autoWake: true,
        },
      },
    },
  });
}

const asks = (ctx: Ctx, what: string): Promise<string> =>
  ctx.harness.run(
    frameworkCast<Flow>(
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
    ),
    what,
    ctx,
  );

const ANSWERS = {
  allow: {
    action: 'allow',
  },
  output: {
    output: 'paid before',
  },
  deny: {
    action: 'deny',
  },
} as const;
type Answer = keyof typeof ANSWERS;

interface Drive {
  readonly answer?: Answer;
  readonly ms?: number;
  /** Settles a turn that is stuck. */
  readonly onStuck?: () => Promise<void>;
}

/** Runs the turn to its end, and answers what is asked. */
async function drive(
  host: AgentHarness,
  { answer = 'allow', ms = 3e3, onStuck }: Drive = {},
): Promise<{
  asked: string[];
  end: string;
}> {
  const asked: string[] = [];
  let end = '';
  await host.execute('go', {
    ...THREAD,
    messageId: 'm-1',
  });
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
      async (error: unknown) => {
        if (onStuck && String(error).includes('stuck')) {
          await onStuck();
          listens();
          return;
        }
        end = String(error);
      },
    );
  };
  listens();
  const last = Date.now() + ms;
  while (!end && Date.now() < last) {
    if ((await host.pending(THREAD)).length > 0) {
      // Long enough for the turn to park.
      await Bun.sleep(15);
    }
    for (const held of await host.pending(THREAD)) {
      const isOutcome = held.reason === 'outcome';
      asked.push(isOutcome ? `outcome ${JSON.stringify(held.args)}` : held.reason);
      await host.execute(
        {
          type: 'noetic:decision',
          callId: held.callId,
          questionId: held.questionId,
          argsHash: held.argsHash,
          ...ANSWERS[isOutcome ? answer : 'allow'],
        },
        THREAD,
      );
    }
    await Bun.sleep(1);
  }
  isOver = true;
  await host.close();
  return {
    asked: asked.filter((one) => one !== 'approval'),
    end: end || 'open',
  };
}

/** A payment of an earlier run that finished, or was cut off, before its host died. */
async function leftBy({
  own,
  kind,
  isCutOff,
  payments,
}: {
  own: StorageAdapter;
  kind: Kind;
  isCutOff: boolean;
  payments: ReadonlyArray<Payment>;
}): Promise<void> {
  const dying = faulty(own, 'fails');
  const reached = Promise.withResolvers<void>();
  const act: Act = async ({ to }) => {
    if (isCutOff) {
      reached.resolve();
      return never();
    }
    return `paid ${to}`;
  };
  const host = hostOf({
    storage: dying.storage,
    act,
    code: async (ctx) => {
      await Promise.all(payments.map((payment) => ctx.harness.run(pays(kind, act), payment, ctx)));
      reached.resolve();
      return never();
    },
  });
  await host.execute('go', {
    ...THREAD,
    messageId: 'm-1',
  });
  await reached.promise;
  await Bun.sleep(5);
  dying.die();
  await leaseElsewhere(own, 0);
}

describe('a payment with a time in its arguments', () => {
  const cells = KINDS.flatMap((kind) =>
    [
      false,
      true,
    ].flatMap((isCutOff) =>
      [
        false,
        true,
      ].flatMap((catches) =>
        [
          false,
          true,
        ].map((parks) => ({
          kind,
          isCutOff,
          catches,
          parks,
        })),
      ),
    ),
  );

  /** A host whose code pays with a new time in each run, and then waits for a person. */
  function comesBack({
    own,
    kind,
    catches = false,
    parks = false,
  }: {
    own: StorageAdapter;
    kind: Kind;
    catches?: boolean;
    parks?: boolean;
  }): {
    host: AgentHarness;
    paid: Payment[];
  } {
    const paid: Payment[] = [];
    let time = 1;
    const act: Act = async (payment) => {
      paid.push(payment);
      return 'paid again';
    };
    return {
      paid,
      host: hostOf({
        storage: own,
        act,
        graceMs: parks ? 0 : 6e4,
        code: async (ctx) => {
          time += 1;
          const pay = ctx.harness.run(
            pays(kind, act),
            {
              to: 'ann',
              at: time,
            },
            ctx,
          );
          const result = await (catches
            ? pay.catch((error: unknown) => (isNoeticError(error) ? error.noeticError.kind : ''))
            : pay);
          return `${result}/${await asks(ctx, 'next')}`;
        },
      }),
    };
  }

  it.each(
    cells,
  )('stops before it is made: $kind, cut off $isCutOff, caught $catches, parks $parks', async ({
    kind,
    isCutOff,
    catches,
    parks,
  }) => {
    const own = storageOf('swap');
    await leftBy({
      own,
      kind,
      isCutOff,
      payments: [
        {
          to: 'ann',
          at: 1,
        },
      ],
    });
    const { host, paid } = comesBack({
      own,
      kind,
      catches,
      parks,
    });
    const { asked, end } = await drive(host);
    if (!isCutOff && !RULE.holdsForFinished) {
      expect({
        asked,
        end,
        paid: paid.length,
      }).toEqual({
        asked: [],
        end: 'paid again/yes',
        paid: parks ? 2 : 1,
      });
      return;
    }
    expect({
      asked,
      paid,
    }).toEqual({
      asked: [],
      paid: [],
    });
    // Also when the code catches it: what it made of that is no result.
    const [stuck] = await host.listStuckRuns();
    expect(stuck?.path).toContain('/pays:');
    if (kind === 'operation') {
      // One that finished is known by the record of what it came to, one that was cut off by its name.
      expect(end).toContain(isCutOff ? "a call of 'bank_pays'" : 'bank_pays({"to":"ann","at":1})');
      return;
    }
    // It names the call, and says what to do.
    expect(end).toContain('pays({"to":"ann","at":1})');
    expect(end).toContain('in a recorded step');
    expect(stuck?.reason).toContain('pays({"to":"ann","at":1})');
  });

  it.each([
    {
      parks: false,
      settled: 1,
    },
    {
      // It comes back once more after a person answered what comes next, with yet another time.
      parks: true,
      settled: RULE.holdsForFinished ? 2 : 1,
    },
  ])('goes on once the host says so: parks $parks', async ({ parks, settled }) => {
    const own = storageOf('swap');
    await leftBy({
      own,
      kind: 'tool',
      isCutOff: true,
      payments: [
        {
          to: 'ann',
          at: 1,
        },
      ],
    });
    const { host, paid } = comesBack({
      own,
      kind: 'tool',
      parks,
    });
    let times = 0;
    const { asked, end } = await drive(host, {
      onStuck: async () => {
        times += 1;
        await host.execute(
          {
            type: 'noetic:decision',
            action: 'continue',
          },
          THREAD,
        );
      },
    });
    expect({
      asked,
      end,
      times,
      paid: paid.length,
    }).toEqual({
      asked: [],
      end: 'paid again/yes',
      times: settled,
      paid: parks ? 2 : 1,
    });
    expect(await host.listStuckRuns()).toEqual([]);
  });

  it.each([
    'plain',
    'guarded',
  ] as const)('stops on any storage: %s', async (storage) => {
    const own = storageOf(storage);
    await leftBy({
      own,
      kind: 'tool',
      isCutOff: true,
      payments: [
        {
          to: 'ann',
          at: 1,
        },
      ],
    });
    const { host, paid } = comesBack({
      own,
      kind: 'tool',
    });
    const { asked, end } = await drive(host);
    expect(end).toContain('stuck');
    expect({
      asked,
      paid,
    }).toEqual({
      asked: [],
      paid: [],
    });
  });

  it('runs from the top once the host says so', async () => {
    const own = storageOf('swap');
    await leftBy({
      own,
      kind: 'tool',
      isCutOff: true,
      payments: [
        {
          to: 'ann',
          at: 1,
        },
      ],
    });
    const { host, paid } = comesBack({
      own,
      kind: 'tool',
    });
    let times = 0;
    const { asked, end } = await drive(host, {
      onStuck: async () => {
        times += 1;
        await host.execute(
          {
            type: 'noetic:decision',
            action: 'restart',
          },
          THREAD,
        );
      },
    });
    expect({
      asked,
      end,
      times,
      paid: paid.length,
    }).toEqual({
      asked: [],
      end: 'paid again/yes',
      times: 1,
      paid: 1,
    });
  });

  it('stops for the same call in whatever order the storage lists its keys', async () => {
    const ends: string[] = [];
    for (const order of [
      (keys: string[]) => keys.sort(),
      (keys: string[]) => keys.sort().reverse(),
    ]) {
      const kept = storageOf('swap');
      const own = {
        ...kept,
        list: async (prefix: string) =>
          order([
            ...(await kept.list(prefix)),
          ]),
      };
      await leftBy({
        own,
        kind: 'tool',
        isCutOff: true,
        payments: [
          'ann',
          'bob',
          'carl',
        ].map((to) => ({
          to,
          at: 1,
        })),
      });
      const { host, paid } = comesBack({
        own,
        kind: 'tool',
      });
      ends.push((await drive(host)).end.replace(/Execution '[^']*'/, ''));
      expect(paid).toEqual([]);
    }
    expect(ends[0]).toContain('stuck');
    expect(ends[1]).toBe(ends[0]);
  });
});

/** What the code comes to on the way back, when `ann` was paid and its host died. */
describe('a list that is read anew', () => {
  const REST = [
    'bob',
    'carl',
    'dora',
  ];
  const LISTS = {
    'a new item first': [
      'bob',
      'ann',
    ],
    'the paid item gone': REST,
  };
  const cells = KINDS.flatMap((kind) =>
    [
      false,
      true,
    ].flatMap((isCutOff) =>
      [
        'a new item first',
        'the paid item gone',
      ].flatMap((list) =>
        [
          false,
          true,
        ].map((isRecorded) => ({
          kind,
          isCutOff,
          list,
          isRecorded,
        })),
      ),
    ),
  );

  it.each(
    cells,
  )('never has an item paid twice: $kind, cut off $isCutOff, $list, read in a step $isRecorded', async ({
    kind,
    isCutOff,
    list,
    isRecorded,
  }) => {
    const own = storageOf('swap');
    const items = frameworkCast<Record<string, string[]>>(LISTS)[list] ?? [];
    const paid: string[] = [];
    const keys = new Set<string>();
    let runs = 0;
    const act: Act = async ({ to }, key) => {
      if (key !== undefined && keys.has(key)) {
        // The bank knows it by its key, and pays nothing.
        return `paid ${to}`;
      }
      keys.add(key ?? '');
      paid.push(to);
      return isCutOff && runs === 1 ? never() : `paid ${to}`;
    };
    const isReady = Promise.withResolvers<void>();
    const code = async (ctx: Ctx): Promise<string> => {
      runs += 1;
      const isFirst = runs === 1;
      const read = async (): Promise<string> => (isFirst ? 'ann' : items.join());
      const all = isRecorded
        ? await ctx.harness.run(
            runCode<ContextData, string, string>({
              id: 'reads',
              execute: read,
            }),
            'all',
            ctx,
          )
        : await read();
      const results: string[] = [];
      for (const to of all.split(',')) {
        results.push(
          await ctx.harness.run(
            pays(kind, act),
            {
              to,
            },
            ctx,
          ),
        );
      }
      if (isFirst) {
        isReady.resolve();
        return never();
      }
      return results.join();
    };
    const dying = faulty(own, 'fails');
    await hostOf({
      storage: dying.storage,
      act,
      code,
    }).execute('go', {
      ...THREAD,
      messageId: 'm-1',
    });
    if (isCutOff) {
      while (paid.length === 0) {
        await Bun.sleep(1);
      }
    } else {
      await isReady.promise;
    }
    await Bun.sleep(5);
    dying.die();
    await leaseElsewhere(own, 0);
    const host = hostOf({
      storage: own,
      act,
      code,
      graceMs: 6e4,
    });
    let times = 0;
    const { asked, end } = await drive(host, {
      onStuck: async () => {
        times += 1;
        await host.execute(
          {
            type: 'noetic:decision',
            action: 'continue',
          },
          THREAD,
        );
      },
    });
    const count = paid.filter((to) => to === 'ann').length;
    if (isRecorded) {
      // The list is the one of the first run, and nothing is left over. A call that was cut off is
      // asked about, or sent again with its key.
      expect(times).toBe(0);
      const outcomes = isCutOff && kind === 'tool' ? 1 : 0;
      expect(count).toBe(1 + outcomes);
      expect(asked).toHaveLength(outcomes);
      expect(end).toBe('paid ann');
      return;
    }
    const isHeldUp = isCutOff || RULE.holdsForFinished;
    // One decision, however many items there are.
    expect(times).toBe(isHeldUp ? 1 : 0);
    expect(end).toBe(items.map((to) => `paid ${to}`).join());
    expect(count - 1).toBeLessThanOrEqual(asked.length);
    expect(paid.filter((to) => to !== 'ann')).toEqual(items.filter((to) => to !== 'ann'));
  });
});

it.each(
  KINDS.map((kind) => ({
    kind,
  })),
)('goes past all that is left after one decision: $kind', async ({ kind }) => {
  const own = storageOf('swap');
  await leftBy({
    own,
    kind,
    isCutOff: true,
    payments: [
      'ann',
      'ben',
      'cid',
    ].map((to) => ({
      to,
    })),
  });
  const paid: string[] = [];
  const act: Act = async ({ to }) => {
    paid.push(to);
    return `paid ${to}`;
  };
  const host = hostOf({
    storage: own,
    act,
    code: async (ctx) => {
      const results: string[] = [];
      for (const to of [
        'dan',
        'eve',
      ]) {
        results.push(
          await ctx.harness.run(
            pays(kind, act),
            {
              to,
            },
            ctx,
          ),
        );
      }
      return results.join();
    },
  });
  let times = 0;
  const { asked, end } = await drive(host, {
    onStuck: async () => {
      times += 1;
      await host.execute(
        {
          type: 'noetic:decision',
          action: 'continue',
        },
        THREAD,
      );
    },
  });
  expect({
    asked,
    end,
    times,
    paid,
  }).toEqual({
    asked: [],
    end: 'paid dan,paid eve',
    times: 1,
    paid: [
      'dan',
      'eve',
    ],
  });
});

describe('a payment that times out, and is made with a new time in the same run', () => {
  it.each(
    [
      false,
      true,
    ].flatMap((isResumed) =>
      [
        'its step has a retry',
        'code catches the error',
      ].map((how) => ({
        isResumed,
        how,
      })),
    ),
  )('is another one only if code says so: resumed $isResumed, $how', async ({ isResumed, how }) => {
    const paid: Payment[] = [];
    let time = 0;
    let runs = 0;
    const act: Act = async (payment) => {
      paid.push(payment);
      assert(paid.length > 1, 'timed out');
      return 'paid';
    };
    const tries = (ctx: Ctx): Promise<string> => {
      time += 1;
      return ctx.harness.run(
        pays('operation', act),
        {
          to: 'ann',
          at: time,
        },
        ctx,
      );
    };
    const { asked, end } = await drive(
      hostOf({
        storage: storageOf('swap'),
        act,
        code: async (ctx) => {
          runs += 1;
          if (isResumed) {
            await asks(ctx, 'first');
          }
          if (how === 'code catches the error') {
            return tries(ctx).catch(() => tries(ctx));
          }
          return ctx.harness.run(
            runCode<ContextData, string, string>({
              id: 'tries',
              execution: {
                retry: {
                  maxAttempts: 2,
                  initialDelay: 1,
                  backoff: 'fixed',
                },
              },
              execute: (_input, at) => tries(at),
            }),
            'go',
            ctx,
          );
        },
      }),
    );
    expect(asked).toEqual([]);
    expect(runs).toBeGreaterThanOrEqual(isResumed ? 2 : 1);
    if (how === 'code catches the error') {
      expect(end).toBe('paid');
      expect(paid).toHaveLength(2);
      return;
    }
    // Nobody knows whether it was made, so the turn ends there.
    expect(paid).toHaveLength(1);
    expect(end).not.toBe('paid');
  });
});

describe('a payment that a verification makes', () => {
  /** Pays in the `act` of a `step.verify`, which has to act on a connection too. */
  const verified = (kind: Kind, act: Act): Flow =>
    frameworkCast<Flow>(
      step.verify({
        id: 'checks',
        subject: 'bank',
        expect: [
          {
            kind: 'sense',
            sense: 'net',
            match: '201',
          },
        ],
        act: [
          frameworkCast<Step>(pays(kind, act)),
          frameworkCast<Step>(
            step.call({
              id: 'notes',
              connection: 'bank',
              op: 'notes',
              args: {},
            }),
          ),
        ],
      }),
    );

  it.each(
    KINDS.flatMap((kind) =>
      [
        false,
        true,
      ].map((isNew) => ({
        kind,
        isNew,
      })),
    ),
  )('is not made again once its host died: $kind, new time $isNew', async ({ kind, isNew }) => {
    const own = storageOf('swap');
    const dying = faulty(own, 'fails');
    const isReady = Promise.withResolvers<void>();
    const paid: Payment[] = [];
    let runs = 0;
    const act: Act = async (payment) => {
      paid.push(payment);
      return 'paid';
    };
    const code = async (ctx: Ctx): Promise<string> => {
      runs += 1;
      const at = isNew ? runs : 1;
      const isFirst = runs === 1;
      const payment = {
        to: 'ann',
        at,
      };
      if (isFirst) {
        await ctx.harness.run(verified(kind, act), payment, ctx);
        isReady.resolve();
        return never();
      }
      await ctx.harness.run(verified(kind, act), payment, ctx);
      return 'checked';
    };
    await hostOf({
      storage: dying.storage,
      act,
      code,
    }).execute('go', {
      ...THREAD,
      messageId: 'm-1',
    });
    await isReady.promise;
    await Bun.sleep(5);
    dying.die();
    await leaseElsewhere(own, 0);
    const { asked, end } = await drive(
      hostOf({
        storage: own,
        act,
        code,
      }),
    );
    const isStopped = RULE.holdsForFinished;
    expect({
      asked,
      paid: paid.length,
    }).toEqual({
      asked: [],
      paid: isNew && !isStopped ? 2 : 1,
    });
    if (isNew && isStopped) {
      // It is the turn that is stuck, not an act that failed.
      expect(end).toStartWith('NoeticError: Execution');
      expect(end).toContain('stuck');
      return;
    }
    expect(end).toBe('checked');
  });
});

/** A payment whose step has the same input whoever it is for: only its arguments say so. */
type Execution = NonNullable<Parameters<typeof invokeTool>[0]['execution']>;

function paysBy(
  kind: Kind,
  act: Act,
  {
    args,
    id = 'pays',
    needsApproval,
    execution,
  }: {
    /** What is paid is known before the step begins, unless this is a function. */
    args: Payment | (() => Payment | Promise<Payment>);
    id?: string;
    needsApproval?: boolean;
    execution?: Execution;
  },
): Flow {
  return frameworkCast<Flow>(
    kind === 'tool'
      ? invokeTool({
          id,
          args,
          execution,
          tool: tool({
            name: 'pays',
            description: 'pays',
            input: PaymentSchema,
            output: z.string(),
            durable: true,
            needsApproval,
            execute: (payment) => act(payment),
          }),
        })
      : step.call({
          id,
          execution,
          connection: 'bank',
          op: 'pays',
          args:
            typeof args === 'function'
              ? async () => ({
                  ...(await args()),
                })
              : {
                  ...args,
                },
        }),
  );
}

const goOn = async (host: AgentHarness): Promise<void> => {
  await host.execute(
    {
      type: 'noetic:decision',
      action: 'continue',
    },
    THREAD,
  );
};

/** The first host has done its part once `isReady`, and dies then. */
async function dies(
  own: StorageAdapter,
  isReady: Promise<void>,
  hostWith: (storage: StorageAdapter) => AgentHarness,
): Promise<void> {
  const dying = faulty(own, 'fails');
  const host = hostWith(dying.storage);
  await host.execute('go', {
    ...THREAD,
    messageId: 'm-1',
  });
  await Promise.race([
    isReady,
    host.getAgentResponse(THREAD).then(({ text }) => assert.fail(`it ended: ${text}`)),
  ]);
  await Bun.sleep(5);
  dying.die();
  await leaseElsewhere(own, 0);
}

describe('a run that writes no more', () => {
  it.each(
    KINDS.flatMap((kind) =>
      [
        'its turn failed',
        'another host took its turn',
      ].map((why) => ({
        kind,
        why,
      })),
    ),
  )('starts no payment, of which the next run would know nothing: $kind, $why', async ({
    kind,
    why,
  }) => {
    const own = storageOf('swap');
    const isReady = Promise.withResolvers<void>();
    const goesOn = Promise.withResolvers<void>();
    let payments = 0;
    const act: Act = async () => {
      payments += 1;
      return 'paid';
    };
    const host = hostOf({
      storage: own,
      act,
      code: async (ctx) => {
        const pay = ctx.harness.run(
          paysBy(kind, act, {
            args: async () => {
              isReady.resolve();
              await goesOn.promise;
              return {
                to: 'ann',
              };
            },
          }),
          'in',
          ctx,
        );
        if (why !== 'its turn failed') {
          return pay;
        }
        await isReady.promise;
        // The other step goes on meanwhile.
        throw new Error('no');
      },
    });
    await host.execute('go', {
      ...THREAD,
      messageId: 'm-1',
    });
    await isReady.promise;
    if (why === 'its turn failed') {
      await expect(host.getAgentResponse(THREAD)).rejects.toThrow('no');
    } else {
      await leaseElsewhere(own);
    }
    goesOn.resolve();
    await Bun.sleep(50);
    expect(payments).toBe(0);
    await host.close();
  });
});

/** A model that calls the tool `job`, under an id that is new each time, and then is done. */
function jobModel(): ReturnType<typeof startFakeOpenRouter> {
  let calls = 0;
  return startFakeOpenRouter((input) => {
    if (JSON.stringify(input).includes('function_call_output')) {
      return [
        {
          type: 'message',
          id: 'm',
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
    }
    calls += 1;
    return [
      {
        type: 'function_call',
        id: `f${calls}`,
        call_id: `c${calls}`,
        name: 'job',
        arguments: '{}',
        status: 'completed',
      },
    ];
  });
}

describe('a payment that the code of a tool of a model makes', () => {
  it.each(
    KINDS.flatMap((kind) =>
      [
        true,
        false,
      ].map((isNewTime) => ({
        kind,
        isNewTime,
      })),
    ),
  )('is not made again unasked: $kind, new time $isNewTime', async ({ kind, isNewTime }) => {
    const model = jobModel();
    const own = storageOf('swap');
    const isReady = Promise.withResolvers<void>();
    const paid: Payment[] = [];
    let time = 0;
    const hostWith = (storage: StorageAdapter): AgentHarness => {
      const act: Act = async (payment) => {
        paid.push(payment);
        if (paid.length === 1) {
          isReady.resolve();
          return never();
        }
        return 'paid again';
      };
      const job = tool({
        name: 'job',
        description: 'pays',
        input: z.object({}),
        output: z.string(),
        execute: async (_args, { harness, ctx }) => {
          assert(ctx);
          time += 1;
          const at = isNewTime ? time : undefined;
          return harness.run(
            paysBy(kind, act, {
              args: {
                to: 'ann',
                at,
              },
            }),
            time,
            ctx,
          );
        },
      });
      return hostOf({
        storage,
        act,
        model: model.baseUrl,
        code: (ctx) =>
          ctx.harness.run(
            frameworkCast<Flow>(
              spawn({
                id: 'child',
                child: callModel({
                  id: 'agent',
                  model: 'test/m',
                  tools: [
                    job,
                  ],
                }),
              }),
            ),
            'go',
            ctx,
          ),
      });
    };
    await dies(own, isReady.promise, hostWith);
    const { asked } = await drive(hostWith(own));
    model.stop();
    const isAsked = !isNewTime && kind === 'tool';
    expect({
      asked,
      paid: paid.length,
    }).toEqual({
      asked: isAsked
        ? [
            'outcome {"to":"ann"}',
          ]
        : [],
      // With a person's word at most.
      paid: isAsked ? 2 : 1,
    });
  });
});

describe('a payment that a step made before it failed', () => {
  it.each(
    KINDS.flatMap((kind) =>
      [
        'a tool of a model',
        'its code',
      ].map((by) => ({
        kind,
        by,
      })),
    ),
  )('is not made again unasked by its next try, though the run before went on with it: $kind by $by', async ({
    kind,
    by,
  }) => {
    const model = jobModel();
    const own = storageOf('swap');
    const isCutOff = Promise.withResolvers<void>();
    const isPaid = Promise.withResolvers<void>();
    const keys: Array<string | undefined> = [];
    let hosts = 0;
    const act: Act = async (_payment, key) => {
      keys.push(key);
      if (hosts === 1) {
        isCutOff.resolve();
        return never();
      }
      return 'paid';
    };
    const hostWith = (storage: StorageAdapter): AgentHarness => {
      hosts += 1;
      const isSecond = hosts === 2;
      let tries = 0;
      const pays = (ctx: Context): Promise<string> =>
        ctx.harness.run(
          paysBy(kind, act, {
            args: {
              to: 'ann',
            },
          }),
          'in',
          ctx,
        );
      const job = tool({
        name: 'job',
        description: 'pays',
        input: z.object({}),
        output: z.string(),
        execute: async (_args, { ctx }) => {
          assert(ctx);
          return pays(ctx);
        },
      });
      const work: Flow =
        by === 'its code'
          ? frameworkCast<Flow>(
              runCode<ContextData, string, string>({
                id: 'work',
                execute: (_input, ctx) => pays(ctx),
              }),
            )
          : frameworkCast<Flow>(
              spawn({
                id: 'work',
                child: callModel({
                  id: 'agent',
                  model: 'test/m',
                  tools: [
                    job,
                  ],
                }),
              }),
            );
      return hostOf({
        storage,
        act,
        model: model.baseUrl,
        code: async (ctx) => {
          const order = runCode<ContextData, string, string>({
            id: 'order',
            execute: async (input, inner) => {
              await inner.harness.run(work, input, inner);
              if (isSecond) {
                isPaid.resolve();
                return never();
              }
              tries += 1;
              if (tries === 1) {
                throw new Error('mail');
              }
              return 'done';
            },
          });
          const tryIt = (): Promise<string> => ctx.harness.run(order, 'go', ctx);
          return tryIt().catch((error: unknown) => {
            if (!String(error).includes('mail')) {
              throw error;
            }
            return tryIt();
          });
        },
      });
    };
    await dies(own, isCutOff.promise, hostWith);
    // The next host asks about it, or sends it again, and is cut off once it is paid.
    const dying = faulty(own, 'fails');
    void drive(hostWith(dying.storage), {
      ms: 500,
    });
    await isPaid.promise;
    await Bun.sleep(5);
    dying.die();
    await leaseElsewhere(own, 0);
    const before = keys.length;
    const { asked, end } = await drive(hostWith(own));
    model.stop();
    expect(end).toBe('done');
    // An operation goes with its first key, and a tool runs only after a person's word.
    const others = keys.slice(before).filter((key) => key === undefined || key !== keys[0]);
    expect(others.length).toBeLessThanOrEqual(asked.length);
  });
});

it('stops for a payment that comes back with a new time and the number of another step', async () => {
  const own = storageOf('swap');
  const isReady = Promise.withResolvers<void>();
  const paid: string[] = [];
  let runs = 0;
  const hostWith = (storage: StorageAdapter): AgentHarness => {
    const act: Act = async ({ to }) => {
      paid.push(to);
      if (paid.length === 1) {
        isReady.resolve();
        return never();
      }
      return to;
    };
    return hostOf({
      storage,
      act,
      approves: async ({ to, at }) => {
        if (to === 'bob' && at === 1) {
          // Its step has its number by then, and makes no payment.
          await never();
        }
      },
      code: async (ctx) => {
        runs += 1;
        const at = runs;
        const pay = (to: string): Promise<string> =>
          ctx.harness.run(
            paysBy('tool', act, {
              needsApproval: to === 'bob',
              args: {
                to,
                at,
              },
            }),
            'in',
            ctx,
          );
        return (
          await Promise.all([
            pay('ann'),
            pay('bob'),
          ])
        ).join();
      },
    });
  };
  await dies(own, isReady.promise, hostWith);
  const { asked, end } = await drive(hostWith(own));
  expect(end).toContain('stuck');
  expect(asked).toEqual([]);
  expect(paid.filter((to) => to === 'ann')).toHaveLength(1);
});

describe('a call that was cut off, and comes back late', () => {
  it.each(
    KINDS.map((kind) => ({
      kind,
    })),
  )('does not stop another one that took its number: $kind', async ({ kind }) => {
    const own = storageOf('swap');
    const isReady = Promise.withResolvers<void>();
    const paid: string[] = [];
    let runs = 0;
    const hostWith = (storage: StorageAdapter): AgentHarness => {
      const act: Act = async ({ to }) => {
        paid.push(to);
        if (paid.length === 1) {
          isReady.resolve();
          return never();
        }
        return to;
      };
      return hostOf({
        storage,
        act,
        code: async (ctx) => {
          runs += 1;
          const isFirst = runs === 1;
          const pay = (to: string): Promise<string> =>
            ctx.harness.run(
              paysBy(kind, act, {
                args: {
                  to,
                },
              }),
              'in',
              ctx,
            );
          if (isFirst) {
            return pay('ann');
          }
          const bob = pay('bob');
          await Bun.sleep(40);
          return [
            await pay('ann'),
            await bob,
          ].join();
        },
      });
    };
    await dies(own, isReady.promise, hostWith);
    const { end } = await drive(hostWith(own));
    expect(end).toBe('ann,bob');
  });
});

describe('a decision to go on', () => {
  it('counts for the stop that it was given for, not for a payment that no stop named', async () => {
    const own = storageOf('swap');
    const isReady = Promise.withResolvers<void>();
    const paid: string[] = [];
    let runs = 0;
    const hostWith =
      (version: string) =>
      (storage: StorageAdapter): AgentHarness => {
        const act: Act = async ({ to }) => {
          paid.push(to);
          if (to === 'ann' && paid.length === 2) {
            isReady.resolve();
            return never();
          }
          return to;
        };
        return hostOf({
          storage,
          act,
          version,
          code: async (ctx) => {
            runs += 1;
            const at = runs;
            const pay = (id: string, to: string, input: string): Promise<string> =>
              ctx.harness.run(
                paysBy('tool', act, {
                  id,
                  // The booking is the same one, in a step with other input.
                  args: {
                    to,
                    at: to === 'ann' ? at : undefined,
                  },
                }),
                input,
                ctx,
              );
            await pay('book', 'hotel', version);
            return pay('pays', 'ann', 'in');
          },
        });
      };
    await dies(own, isReady.promise, hostWith('v1'));
    const second = hostWith('v2')(own);
    const stops: string[] = [];
    const annsBefore: number[] = [];
    await drive(second, {
      onStuck: async () => {
        const [stuck] = await second.listStuckRuns();
        assert(stuck);
        stops.push(stuck.path.includes('/book') ? 'book' : 'pays');
        annsBefore.push(paid.filter((to) => to === 'ann').length);
        await goOn(second);
      },
    });
    // Each payment is made again only after a stop at it.
    expect(stops.at(-1)).toBe('pays');
    expect(annsBefore.at(-1)).toBe(1);
  });

  it('is on record as used before any payment goes out, though several go side by side', async () => {
    const own = storageOf('swap');
    const isReady = Promise.withResolvers<void>();
    const isNoting = Promise.withResolvers<void>();
    const paid: string[] = [];
    let runs = 0;
    const act: Act = async ({ to }) => {
      paid.push(to);
      if (to === 'ann') {
        isReady.resolve();
        return never();
      }
      return to;
    };
    const hostWith = (storage: StorageAdapter): AgentHarness =>
      hostOf({
        storage,
        act,
        code: async (ctx) => {
          runs += 1;
          const at = runs;
          const pay = (to: string): Promise<string> =>
            ctx.harness.run(
              pays('tool', act),
              {
                to,
                at,
              },
              ctx,
            );
          if (at === 1) {
            return pay('ann');
          }
          return (
            await Promise.all([
              pay('bob'),
              pay('carl'),
            ])
          ).join();
        },
      });
    await dies(own, isReady.promise, hostWith);
    const goesOn = Promise.withResolvers<void>();
    const second = hostWith(
      gated(own, async (key, next) => {
        if (next !== undefined && key.includes('/passed:')) {
          isNoting.resolve();
          await goesOn.promise;
        }
      }),
    );
    let paidMeanwhile: string[] = [];
    const { end } = await drive(second, {
      onStuck: async () => {
        void goOn(second);
        await isNoting.promise;
        await Bun.sleep(30);
        paidMeanwhile = [
          ...paid,
        ];
        goesOn.resolve();
      },
    });
    expect(paidMeanwhile).toEqual([
      'ann',
    ]);
    expect(end).toBe('bob,carl');
  });
});

describe('steps whose ids have a colon', () => {
  it('are others: one that is gone from a list does not stop the next', async () => {
    const own = storageOf('swap');
    const isReady = Promise.withResolvers<void>();
    const paid: string[] = [];
    let runs = 0;
    const act: Act = async ({ to }) => {
      paid.push(to);
      return to;
    };
    const hostWith = (storage: StorageAdapter): AgentHarness =>
      hostOf({
        storage,
        act,
        code: async (ctx) => {
          runs += 1;
          const to = runs === 1 ? 'ann' : 'bob';
          const result = await ctx.harness.run(
            paysBy('tool', act, {
              id: `pays:${to}`,
              args: {
                to,
              },
            }),
            'in',
            ctx,
          );
          if (runs === 1) {
            isReady.resolve();
            return never();
          }
          return result;
        },
      });
    await dies(own, isReady.promise, hostWith);
    const { asked, end } = await drive(hostWith(own));
    expect({
      asked,
      end,
      paid,
    }).toEqual({
      asked: [],
      end: 'bob',
      paid: [
        'ann',
        'bob',
      ],
    });
  });

  it('are others in one run: a call that is equal but for its step is made', async () => {
    const paid: string[] = [];
    const act: Act = async (_payment, key) => {
      paid.push(key ?? '');
      return 'paid';
    };
    const { asked, end } = await drive(
      hostOf({
        storage: storageOf('swap'),
        act,
        code: async (ctx) => {
          const pay = (to: string, fails: boolean): Promise<string> =>
            ctx.harness.run(
              runCode<ContextData, string, string>({
                id: `does:${to}`,
                execute: async (_input, inner) => {
                  await inner.harness.run(
                    paysBy('operation', act, {
                      args: {
                        to: 'club',
                      },
                    }),
                    'in',
                    inner,
                  );
                  if (fails) {
                    throw new Error('mail');
                  }
                  return to;
                },
              }),
              'in',
              ctx,
            );
          await pay('ann', true).catch(() => '');
          return pay('bob', false);
        },
      }),
    );
    expect({
      asked,
      end,
    }).toEqual({
      asked: [],
      end: 'bob',
    });
    expect(new Set(paid).size).toBe(2);
  });
});

describe('a payment by a step with settings of its own', () => {
  const runs = (
    kind: Kind,
    execution: Execution,
    changed: {
      at?: true;
    },
  ): {
    paid: Payment[];
    run: Promise<{
      asked: unknown;
      end: unknown;
    }>;
  } => {
    const paid: Payment[] = [];
    const act: Act = async (payment) => {
      paid.push(payment);
      return `paid ${paid.length}`;
    };
    const own = storageOf('swap');
    const isReady = Promise.withResolvers<void>();
    let count = 0;
    const hostWith = (storage: StorageAdapter): AgentHarness =>
      hostOf({
        storage,
        act,
        code: async (ctx) => {
          count += 1;
          const isFirst = count === 1;
          const result = await ctx.harness.run(
            paysBy(kind, act, {
              args: {
                to: 'ann',
                ...(changed.at && {
                  at: count,
                }),
              },
              execution,
            }),
            `run ${count}`,
            ctx,
          );
          if (isFirst) {
            isReady.resolve();
            return never();
          }
          return result;
        },
      });
    return {
      paid,
      run: dies(own, isReady.promise, hostWith).then(() => drive(hostWith(own))),
    };
  };
  const keyed = {
    replayKey: () => 'order-7',
  };

  for (const kind of [
    'tool',
    'operation',
  ] as const) {
    it(`stops for one that finished under a replay key, with a new time (${kind})`, async () => {
      const { paid, run } = runs(kind, keyed, {
        at: true,
      });
      await run;
      expect(paid).toHaveLength(RULE.holdsForFinished ? 1 : 2);
    });
  }

  it('takes the result of a finished operation under a replay key though the input is new', async () => {
    const { paid, run } = runs('operation', keyed, {});
    expect(await run).toMatchObject({
      asked: [],
      end: 'paid 1',
    });
    expect(paid).toHaveLength(1);
  });

  it('makes no payment of a step that is not recorded again', async () => {
    const execution = {
      durable: false,
    };
    const same = runs('tool', execution, {});
    const other = runs('tool', execution, {
      at: true,
    });
    expect(await same.run).toEqual({
      asked: [],
      end: 'paid 1',
    });
    expect(same.paid).toHaveLength(1);
    await other.run;
    expect(other.paid).toHaveLength(RULE.holdsForFinished ? 1 : 2);
  });
});

describe('a run that is no turn', () => {
  const cases = (
    [
      'tool',
      'operation',
    ] as const
  ).flatMap((by) =>
    [
      true,
      false,
    ].flatMap((isCutOff) =>
      (
        [
          'another action',
          'the same one',
          'no',
        ] as const
      ).flatMap((said) =>
        [
          true,
          false,
        ].map((isHeard) => ({
          by,
          isCutOff,
          said,
          isHeard,
        })),
      ),
    ),
  );
  for (const { by, isCutOff, said, isHeard } of cases) {
    const title = `${by}, ${isCutOff ? 'cut off' : 'finished'}, answer: ${said}, ${isHeard ? 'while it waits' : 'once it ended'}`;
    it(`asks about a payment that comes back with a new time (${title})`, async () => {
      const own = storageOf('swap');
      const dying = faulty(own, 'fails');
      const isReady = Promise.withResolvers<void>();
      const paid: Payment[] = [];
      let runs = 0;
      const act: Act = async (payment) => {
        paid.push(payment);
        if (paid.length === 1 && isCutOff) {
          isReady.resolve();
          return never();
        }
        return `paid ${paid.length}`;
      };
      const flow = runCode<ContextData, string, string>({
        id: 'code',
        execute: async (_input, ctx) => {
          runs += 1;
          const isFirst = runs === 1;
          const result = await ctx.harness.run(
            paysBy(by, act, {
              args: {
                to: 'ann',
                at: runs,
              },
            }),
            `run ${runs}`,
            ctx,
          );
          if (isFirst) {
            isReady.resolve();
            return never();
          }
          return result;
        },
      });
      const code = async (): Promise<string> => '';
      const first = hostOf({
        storage: dying.storage,
        act,
        code,
      });
      const ctx = first.createContext();
      void first.run(flow, 'go', ctx);
      await isReady.promise;
      dying.die();
      const second = hostOf({
        storage: own,
        act,
        code,
        // It leaves the question to `pending()`.
        onHeld: isHeard ? async () => undefined : undefined,
      });
      const restored = await second.restore(ctx.id);
      assert(restored);
      const again = (): Promise<unknown> =>
        second.run(flow, 'go', restored).catch((error: unknown) => error);
      let end = again();
      const scope = {
        executionId: ctx.id,
      };
      if (!isCutOff && !RULE.holdsForFinished) {
        expect(await end).toBe('paid 2');
        expect(await second.pending(scope)).toEqual([]);
        return;
      }
      if (!isHeard) {
        // Nobody would hear of the question: it ends, and says how to settle it.
        const error = await end;
        assert(isNoeticError(error));
        expect(error.noeticError.kind).toBe(
          by === 'tool' ? 'turn_stuck' : 'connection_outcome_unknown',
        );
        expect(error.message).toContain(`harness.pending({ executionId: '${ctx.id}' })`);
        // So does each run until there is an answer.
        expect(isNoeticError(await again())).toBe(true);
        expect(paid).toHaveLength(1);
      }
      while ((await second.pending(scope)).length === 0) {
        await Bun.sleep(5);
      }
      const [held] = await second.pending(scope);
      assert(held);
      expect(held.reason).toBe('outcome');
      expect(JSON.stringify(held.request)).toContain('other arguments');
      expect(paid).toHaveLength(1);
      const answers = {
        'another action': {
          action: 'allow',
        },
        'the same one': {
          output: 'was paid',
        },
        no: {
          action: 'deny',
        },
      } as const;
      await second.execute({
        type: 'noetic:decision',
        callId: held.callId,
        executionId: ctx.id,
        ...answers[said],
      });
      end = isHeard ? end : again();
      const ended = await end;
      if (said === 'no') {
        expect(isNoeticError(ended)).toBe(true);
      } else {
        expect(ended).toBe(said === 'another action' ? 'paid 2' : 'was paid');
      }
      expect(paid).toHaveLength(said === 'another action' ? 2 : 1);
      expect(await second.pending(scope)).toEqual([]);
    });
  }

  it('waits for a person about a cut-off call that comes back as it was made, and warns once', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const own = storageOf('swap');
      const dying = faulty(own, 'fails');
      const isReady = Promise.withResolvers<void>();
      let paid = 0;
      const act: Act = async () => {
        paid += 1;
        isReady.resolve();
        return never();
      };
      const flow = runCode<ContextData, string, string>({
        id: 'code',
        execute: (_input, ctx) =>
          ctx.harness.run(
            paysBy('tool', act, {
              args: {
                to: 'ann',
                at: 1,
              },
            }),
            'in',
            ctx,
          ),
      });
      const [first, second] = [
        dying.storage,
        own,
      ].map((storage) =>
        hostOf({
          storage,
          act,
          code: async () => '',
        }),
      );
      assert(first && second);
      const ctx = first.createContext();
      void first.run(flow, 'go', ctx);
      await isReady.promise;
      dying.die();
      const restored = await second.restore(ctx.id);
      assert(restored);
      const end = second.run(flow, 'go', restored);
      const scope = {
        executionId: ctx.id,
      };
      while ((await second.pending(scope)).length === 0) {
        await Bun.sleep(5);
      }
      const [held] = await second.pending(scope);
      assert(held);
      expect(warn.mock.calls.filter(([text]) => String(text).includes(held.callId))).toHaveLength(
        1,
      );
      await second.execute({
        type: 'noetic:decision',
        callId: held.callId,
        executionId: ctx.id,
        output: 'was paid',
      });
      expect(await end).toBe('was paid');
      expect(paid).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("ends on a question about a model's call that nobody hears of, and keeps what the call came to", async () => {
    const model = jobModel();
    let paid = 0;
    let mails = 0;
    let runs = 0;
    const job = tool({
      name: 'job',
      description: 'pays',
      input: z.object({}),
      output: z.string(),
      durable: true,
      execute: async () => {
        paid += 1;
        return 'paid';
      },
    });
    // The mail fails after the payment, and the order is made once more.
    const order = runCode<ContextData, string, string>({
      id: 'order',
      execute: async (_input, ctx) => {
        runs += 1;
        await ctx.harness.run(
          spawn({
            id: 'work',
            child: callModel({
              id: 'agent',
              model: 'test/m',
              tools: [
                job,
              ],
            }),
          }),
          `go at ${runs}`,
          ctx,
        );
        mails += 1;
        if (mails === 1) {
          throw new Error('no mail');
        }
        return 'mailed';
      },
    });
    const flow = runCode<ContextData, string, string>({
      id: 'flow',
      execute: (input, ctx) =>
        ctx.harness.run(order, input, ctx).catch(() => ctx.harness.run(order, input, ctx)),
    });
    const host = hostOf({
      storage: storageOf('swap'),
      act: never,
      code: async () => '',
      model: model.baseUrl,
    });
    const ctx = host.createContext();
    const go = (): Promise<unknown> => host.run(flow, 'go', ctx).catch((error: unknown) => error);
    try {
      const error = await go();
      assert(isNoeticError(error));
      expect(error.noeticError.kind).toBe('turn_stuck');
      const scope = {
        executionId: ctx.id,
      };
      expect(await host.pending(scope)).toHaveLength(1);
      expect(paid).toBe(1);
      // A run that begins anew finds what the call came to.
      expect(await go()).toBe('mailed');
      expect(paid).toBe(1);
    } finally {
      model.stop();
    }
  });
});

describe('two live hosts', () => {
  it.each(
    KINDS.map((kind) => ({
      kind,
    })),
  )('do not both pay, though the first one lost the turn as it paid: $kind', async ({ kind }) => {
    const own = storageOf('swap');
    const goesOn = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const paid: string[] = [];
    let time = 0;
    const hostNamed = (name: string): AgentHarness => {
      const act: Act = async () => {
        paid.push(name);
        if (name === 'first') {
          reached.resolve();
          await goesOn.promise;
        }
        return `paid by the ${name}`;
      };
      return hostOf({
        storage: own,
        act,
        code: (ctx) => {
          time += 1;
          return ctx.harness.run(
            pays(kind, act),
            {
              to: 'ann',
              at: time,
            },
            ctx,
          );
        },
      });
    };
    const first = hostNamed('first');
    await first.execute('go', {
      ...THREAD,
      messageId: 'm-1',
    });
    await reached.promise;
    await leaseElsewhere(own, 0);
    const second = hostNamed('second');
    let times = 0;
    const { asked, end } = await drive(second, {
      onStuck: async () => {
        times += 1;
        expect(paid).toEqual([
          'first',
        ]);
        // The first host goes on meanwhile, and has nothing to say any more.
        goesOn.resolve();
        await Bun.sleep(20);
        await second.execute(
          {
            type: 'noetic:decision',
            action: 'continue',
          },
          THREAD,
        );
      },
    });
    await first.close();
    expect({
      asked,
      end,
      times,
      paid,
    }).toEqual({
      asked: [],
      end: 'paid by the second',
      times: 1,
      paid: [
        'first',
        'second',
      ],
    });
  });
});

describe('steps that come in another order', () => {
  it.each(
    KINDS.map((kind) => ({
      kind,
    })),
  )('are not asked about the ones still to come: $kind', async ({ kind }) => {
    const paid: string[] = [];
    const act: Act = async ({ to }) => {
      paid.push(to);
      return `paid ${to}`;
    };
    let runs = 0;
    const { asked, end } = await drive(
      hostOf({
        storage: storageOf('swap'),
        act,
        code: async (ctx) => {
          runs += 1;
          const isBack = runs > 1;
          const pay = (to: string): Promise<string> =>
            ctx.harness.run(
              pays(kind, act),
              {
                to,
              },
              ctx,
            );
          // `ann` waits for approval while `bob` is paid. On the way back `ann` comes first.
          const all = await Promise.all([
            asks(ctx, 'ann').then(() => pay('ann')),
            Bun.sleep(isBack ? 20 : 0).then(() => pay('bob')),
          ]);
          return all.join();
        },
      }),
    );
    expect({
      asked,
      end,
      paid,
    }).toEqual({
      asked: [],
      end: 'paid ann,paid bob',
      paid: [
        'bob',
        'ann',
      ],
    });
  });
});

describe('the wait before a stop', () => {
  /** A turn that left one payment, and goes on with `code`, which makes another one. */
  async function goesOn(
    code: (ctx: Ctx, pay: (at?: Ctx) => Promise<string>) => Promise<string>,
  ): Promise<{
    asked: string[];
    end: string;
    host: AgentHarness;
    paid: number;
  }> {
    const own = storageOf('swap');
    const dying = faulty(own, 'fails');
    const done = Promise.withResolvers<void>();
    let paid = 0;
    const act: Act = async ({ at }) => {
      paid += 1;
      if (at === 1) {
        done.resolve();
        return never();
      }
      return 'paid';
    };
    const payAt = (ctx: Ctx, at: number): Promise<string> =>
      ctx.harness.run(
        pays('tool', act),
        {
          to: 'ann',
          at,
        },
        ctx,
      );
    const first = hostOf({
      storage: dying.storage,
      act,
      code: (ctx) =>
        code(ctx, async (at = ctx) => {
          await payAt(at, 1);
          return never();
        }),
    });
    await first.execute('go', {
      ...THREAD,
      messageId: 'm-1',
    });
    await done.promise;
    await Bun.sleep(5);
    dying.die();
    await leaseElsewhere(own, 0);
    const host = hostOf({
      storage: own,
      act,
      code: (ctx) => code(ctx, (at = ctx) => payAt(at, 2)),
    });
    return {
      ...(await drive(host)),
      host,
      paid,
    };
  }

  it('ends beside a step that waits for a person', async () => {
    const { asked, end } = await goesOn(async (ctx, pay) =>
      (
        await Promise.all([
          asks(ctx, 'beside'),
          pay(),
        ])
      ).join(),
    );
    expect(asked).toEqual([]);
    expect(end).toContain('stuck');
  });

  it('ends in a path beside one that has no room to start', async () => {
    const { asked, end } = await goesOn((ctx, pay) =>
      ctx.harness.run(
        inParallel<ContextData, string, string>({
          id: 'all',
          mode: 'all',
          concurrency: 1,
          paths: [
            runCode<ContextData, string, string>({
              id: 'one',
              execute: (_input, at) => pay(at),
            }),
            runCode<ContextData, string, string>({
              id: 'two',
              execute: async () => 'two',
            }),
          ],
          merge: (all) => all.join(),
        }),
        'go',
        ctx,
      ),
    );
    expect(asked).toEqual([]);
    expect(end).toContain('stuck');
  });

  it('ends in a step of a step', async () => {
    const { asked, end } = await goesOn((ctx, pay) =>
      ctx.harness.run(
        runCode<ContextData, string, string>({
          id: 'holds',
          execute: (_input, at) => pay(at),
        }),
        'go',
        ctx,
      ),
    );
    expect(asked).toEqual([]);
    expect(end).toContain('stuck');
  });

  it('is over as soon as the other steps are', async () => {
    const { asked, end } = await goesOn(async (ctx, pay) =>
      (
        await Promise.all([
          ctx.harness.run(
            runCode<ContextData, string, string>({
              id: 'slow',
              execute: async () => {
                await Bun.sleep(300);
                return 'slow';
              },
            }),
            'go',
            ctx,
          ),
          pay(),
        ])
      ).join(),
    );
    expect(asked).toEqual([]);
    expect(end).toContain('stuck');
  });

  /** What `untilQuiet` does as time goes by, with a clock of its own. */
  async function waited(parking: Parking, isSettled: () => boolean = () => false): Promise<number> {
    let now = 0;
    const clock = spyOn(Date, 'now').mockImplementation(() => now);
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(
      frameworkCast<typeof setTimeout>((then: () => void, ms: number) => {
        now += ms;
        queueMicrotask(then);
      }),
    );
    try {
      await parking.untilQuiet('/code#0/pays#0', isSettled);
      return now;
    } finally {
      clock.mockRestore();
      timer.mockRestore();
    }
  }
  const parkingWith = (...paths: string[]): Parking => {
    const parking = new Parking();
    for (const path of [
      '/code#0',
      '/code#0/pays#0',
      ...paths,
    ]) {
      parking.enter(path);
    }
    return parking;
  };

  it('ends though a step in flight waits for the one that asks, as by a promise or a channel', async () => {
    expect(await waited(parkingWith('/code#0/other#0'))).toBe(3e4);
  });

  it('ends once nothing else goes on', async () => {
    expect(await waited(parkingWith())).toBe(100);
    const parking = parkingWith('/code#0/other#0');
    parking.wait('/code#0/other#0', Number.POSITIVE_INFINITY);
    expect(await waited(parking)).toBe(100);
  });

  it('does not wait for another step that asks too', async () => {
    const parking = parkingWith('/code#0/other#0');
    void parking.untilQuiet('/code#0/other#0', () => false);
    expect(await waited(parking)).toBe(100);
  });

  it('ends with what its step throws, and leaves nothing behind', async () => {
    const parking = parkingWith();
    const over = parking.untilQuiet('/code#0/pays#0', () => {
      throw new Error('cancelled');
    });
    await expect(over).rejects.toThrow('cancelled');
    expect(await waited(parking, () => true)).toBe(0);
  });

  it.each([
    'abort',
    'interrupt',
  ])('ends with the turn: %s', async (how) => {
    const own = storageOf('swap');
    const dying = faulty(own, 'fails');
    const isReady = Promise.withResolvers<void>();
    let paid = 0;
    let runs = 0;
    const act: Act = async () => {
      paid += 1;
      isReady.resolve();
      return never();
    };
    const code = async (ctx: Ctx): Promise<string> => {
      runs += 1;
      if (runs > 2) {
        return 'after';
      }
      const pay = ctx.harness.run(
        pays('tool', act),
        {
          to: 'ann',
          at: runs,
        },
        ctx,
      );
      if (runs === 1) {
        return pay;
      }
      const slow = runCode<ContextData, string, string>({
        id: 'slow',
        execute: () => never(),
      });
      return (
        await Promise.all([
          pay,
          ctx.harness.run(slow, 'go', ctx),
        ])
      ).join();
    };
    await hostOf({
      storage: dying.storage,
      act,
      code,
    }).execute('go', {
      ...THREAD,
      messageId: 'm-1',
    });
    await isReady.promise;
    await Bun.sleep(5);
    dying.die();
    await leaseElsewhere(own, 0);
    const host = hostOf({
      storage: own,
      act,
      code,
    });
    await host.execute('go', {
      ...THREAD,
      messageId: 'm-1',
    });
    while (runs < 2) {
      await Bun.sleep(1);
    }
    await Bun.sleep(20);
    if (how === 'abort') {
      await host.abort(THREAD);
      expect(await host.pending(THREAD)).toEqual([]);
    } else {
      await host.execute('stop', {
        ...THREAD,
        messageId: 'm-2',
        deliveryMode: 'interrupt',
      });
      const last = Date.now() + 2e3;
      while (runs < 3 && Date.now() < last) {
        await Bun.sleep(1);
      }
      expect(runs).toBe(3);
    }
    expect(paid).toBe(1);
    await host.close();
  });
});

it('asks nothing without storage', async () => {
  let time = 0;
  let paid = 0;
  const act: Act = async () => {
    paid += 1;
    return 'paid';
  };
  const { asked, end } = await drive(
    hostOf({
      act,
      code: async (ctx) => {
        const all: string[] = [];
        for (; time < 3; time += 1) {
          all.push(
            await ctx.harness.run(
              pays('tool', act),
              {
                to: 'ann',
                at: time,
              },
              ctx,
            ),
          );
        }
        return all.join();
      },
    }),
  );
  expect({
    asked,
    end,
    paid,
  }).toEqual({
    asked: [],
    end: 'paid,paid,paid',
    paid: 3,
  });
});
