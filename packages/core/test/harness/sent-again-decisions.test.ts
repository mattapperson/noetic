/**
 * A decision whose `execute()` rejected, since storage failed as it was written, is sent again. It
 * counts once, whether the first one was stored or not, and the host that hears it goes on with the
 * turn (spec 23 § Versions, spec 08 § Held tool calls).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { ContextData, DecisionItem, Item, StorageAdapter } from '@noetic-tools/types';
import { isNoeticError } from '@noetic-tools/types';
import { z } from 'zod';
import { invokeTool, runCode, step } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { createInMemoryConnection } from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import { quickLooks, storageOf, THREAD } from './_worker';

quickLooks();

const open: AgentHarness[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((host) => host.close()));
});

async function until(what: string, isSo: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 3000; i += 1) {
    if (await isSo()) {
      return;
    }
    await Bun.sleep(2);
  }
  throw new Error(`it did not come to that: ${what}`);
}

const ACTIONS = [
  'allow',
  'output',
  'deny',
  'continue',
  'restart',
  'abandon',
] as const;
type Action = (typeof ACTIONS)[number];
type Kind = 'plain' | 'swap' | 'guarded';
type Fate = 'lost' | 'landed' | 'none';

const isSettling = (action: Action): action is 'continue' | 'restart' | 'abandon' =>
  action === 'continue' || action === 'restart' || action === 'abandon';

interface StoredThread {
  readonly done?: ReadonlyArray<{
    readonly executionId?: string;
    readonly messageIds: ReadonlyArray<string>;
    readonly steers?: ReadonlyArray<string>;
  }>;
  readonly steers?: ReadonlyArray<{
    readonly id: string;
  }>;
  readonly turn?: {
    readonly executionId: string;
    readonly messageIds: ReadonlyArray<string>;
    readonly takenSteers?: ReadonlyArray<string>;
    readonly cut?: unknown;
    readonly stopped?: unknown;
    readonly stuck?: unknown;
  };
}

/** A turn whose payment to Ann a host died in, at rest on another: its call is held, or it is stuck. */
class Paying {
  readonly paid: string[] = [];
  runs = 0;
  /** The payments of a run, one after the other. Each has another time in each run. */
  payees = [
    'ann',
  ];
  private readonly storage: StorageAdapter;
  private readonly ids = new Map<AgentHarness, number>();
  private readonly dead = new Set<number>();
  /** The turn asks a person once it has paid. */
  asks = false;
  /** Payments do not come back. */
  private hangs = true;
  /** Payments wait for this. */
  holds: Promise<void> | undefined;
  /** A decision makes two writes at most, for its call and its thread. The one that fails, counted from when a decision is sent, and whether it is stored all the same. */
  private failing:
    | {
        left: number;
        readonly lands: boolean;
      }
    | undefined;
  /** How many writes failed. */
  failed = 0;

  constructor(
    kind: Kind,
    private readonly isStop: boolean,
  ) {
    this.storage = storageOf(kind);
  }

  /** Has the write `nth` from here fail. */
  failWrite(nth: number, fate: Fate): void {
    this.failing =
      fate === 'none'
        ? undefined
        : {
            left: nth,
            lands: fate === 'landed',
          };
  }

  writesWork(): void {
    this.failing = undefined;
  }

  private async write<T>(host: number, act: () => Promise<T>): Promise<T> {
    if (this.dead.has(host)) {
      return new Promise(() => undefined);
    }
    const failing = this.failing;
    if (!failing) {
      return act();
    }
    failing.left -= 1;
    if (failing.left !== 0) {
      return act();
    }
    this.failed += 1;
    if (failing.lands) {
      await act();
    }
    throw new Error('the disk is full');
  }

  private storageFor(host: number): StorageAdapter {
    const { storage } = this;
    const { swap, swapGuarded } = storage;
    return {
      get: (key) => storage.get(key),
      list: (prefix) => storage.list(prefix),
      set: (key, value) => this.write(host, () => storage.set(key, value)),
      delete: (key) => this.write(host, () => storage.delete(key)),
      ...(swap && {
        swap: (key, prev, next) => this.write(host, () => swap(key, prev, next)),
      }),
      ...(swapGuarded && {
        swapGuarded: (change) => this.write(host, () => swapGuarded(change)),
      }),
    };
  }

  host(): AgentHarness {
    const id = this.ids.size + 1;
    const send = async (to: string): Promise<string> => {
      this.paid.push(to);
      const result = this.hangs ? new Promise<string>(() => undefined) : `paid ${to}`;
      await this.holds;
      return result;
    };
    const pay = tool({
      name: 'pay',
      description: 'Pays',
      durable: true,
      input: z.object({
        to: z.string(),
      }),
      output: z.string(),
      execute: ({ to }) => send(to),
    });
    const asking = invokeTool({
      id: 'ask',
      tool: tool({
        name: 'ask',
        description: 'Asks',
        needsApproval: true,
        input: z.object({}),
        output: z.string(),
        execute: async () => 'yes',
      }),
    });
    const made = new AgentHarness({
      name: 'paying',
      params: {},
      agentGraph: runCode<ContextData, string, string>({
        id: 'root',
        execute: async (_input, ctx) => {
          this.runs += 1;
          const at = this.runs;
          const said: string[] = [];
          for (const to of this.payees) {
            const paying = this.isStop
              ? step.call({
                  id: `pay-${to}`,
                  connection: 'bank',
                  op: 'send',
                  args: {
                    to,
                    at,
                  },
                })
              : invokeTool({
                  id: `pay-${to}`,
                  tool: pay,
                  args: {
                    to,
                  },
                });
            said.push(await ctx.harness.run(paying, 'x', ctx));
          }
          if (this.asks) {
            await ctx.harness.run(asking, {}, ctx);
          }
          return said.join();
        },
      }),
      connections: {
        bank: createInMemoryConnection({
          name: 'bank',
          instance: 'same',
          operations: {
            send: {
              effects: true,
              run: (args) => send(String(Reflect.get(Object(args), 'to'))),
            },
          },
        }),
      },
      environment: {
        storage: {
          adapter: this.storageFor(id),
          park: {
            graceMs: 0,
            autoWake: false,
          },
        },
      },
    });
    this.ids.set(made, id);
    open.push(made);
    return made;
  }

  /** Has the turn go on at `host`, which dies in Ann's payment. */
  async diesIn(start: (host: AgentHarness) => Promise<unknown>, host = this.host()): Promise<void> {
    const paid = this.paid.length;
    this.hangs = true;
    void start(host).catch(() => undefined);
    await until('a payment', () => this.paid.length > paid);
    this.hangs = false;
    this.dead.add(this.ids.get(host) ?? assert.fail());
    open.splice(open.indexOf(host), 1);
    for (const key of await this.storage.list('')) {
      if (key.includes('lease')) {
        await this.storage.delete(key);
      }
    }
  }

  /** The host that has the turn once the first one died in Ann's payment. */
  async takenOver(): Promise<AgentHarness> {
    await this.diesIn((host) => host.execute('go', THREAD));
    const next = this.host();
    await this.comesToRest(next);
    return next;
  }

  /** Wakes the turn at `host`, where it comes to wait for a person. */
  async comesToRest(host: AgentHarness): Promise<void> {
    void host.wake(THREAD).catch(() => undefined);
    await until('a question', async () => (await this.waiting(host)) !== undefined);
    if (this.isStop) {
      await host.waitForIdle();
    }
  }

  async record(): Promise<StoredThread> {
    return (await this.storage.get<StoredThread>(`session:${THREAD.threadId}`)) ?? {};
  }

  /** Whether the turn is over. A run whose own write failed is cut: that one takes a wake. */
  async isOver(host: AgentHarness): Promise<boolean> {
    const turn = (await this.record()).turn;
    if (turn?.cut) {
      void host.wake(THREAD).catch(() => undefined);
    }
    return turn === undefined || turn.stopped !== undefined;
  }

  /** What names the question that the turn waits with. */
  async waiting(host: AgentHarness) {
    if (this.isStop) {
      const [stuck] = await host.listStuckRuns();
      return (
        stuck && {
          questionId: stuck.questionId,
        }
      );
    }
    const [held] = await host.pending(THREAD);
    return (
      held && {
        callId: held.callId,
        questionId: held.questionId,
      }
    );
  }
}

function decisionOf(
  action: Action,
  question: {
    callId?: string;
    questionId?: string;
  },
): DecisionItem {
  const type = 'noetic:decision';
  if (isSettling(action)) {
    return {
      type,
      action,
      ...(question.questionId !== undefined && {
        questionId: question.questionId,
      }),
    };
  }
  const named = {
    type,
    callId: question.callId ?? assert.fail(),
    questionId: question.questionId,
  } as const;
  return action === 'output'
    ? {
        ...named,
        output: 'by hand',
      }
    : {
        ...named,
        action,
      };
}

const kindOf = (error: unknown): string =>
  isNoeticError(error) ? error.noeticError.kind : String(error);
const said = (text: string): Item => ({
  type: 'message',
  id: 'item',
  role: 'user',
  status: 'completed',
  content: [
    {
      type: 'input_text',
      text,
    },
  ],
});
const send = (host: AgentHarness, item: DecisionItem): Promise<string> =>
  host.execute(item, THREAD).then(() => 'taken', kindOf);

/** How often Ann is paid in all, with the first time that nobody knows of. */
const PAID: Record<Action, number> = {
  allow: 2,
  output: 1,
  deny: 1,
  continue: 2,
  restart: 2,
  abandon: 1,
};

const rows = (
  [
    'plain',
    'swap',
    'guarded',
  ] as const
).flatMap((kind) =>
  ACTIONS.flatMap((action) =>
    (
      [
        'here',
        'at another host',
      ] as const
    ).map((where) => ({
      kind,
      action,
      where,
    })),
  ),
);

describe('a decision sent again', () => {
  it.each(
    rows.flatMap((row) =>
      (
        [
          'lost',
          'landed',
        ] as const
      ).flatMap((fate) =>
        [
          1,
          2,
        ].map((nth) => ({
          ...row,
          fate,
          nth,
        })),
      ),
    ),
  )('counts once after a write that failed, and the turn goes on: %j', async ({
    kind,
    action,
    where,
    fate,
    nth,
  }) => {
    const paying = new Paying(kind, isSettling(action));
    const host = await paying.takenOver();
    const decision = decisionOf(action, (await paying.waiting(host)) ?? assert.fail());
    const runs = paying.runs;
    paying.failWrite(nth, fate);
    await send(host, decision);
    paying.writesWork();
    let on = host;
    if (where === 'at another host') {
      // Without a lease one host at a time has the thread.
      if (kind === 'plain') {
        await host.close();
      }
      on = paying.host();
    }
    await send(on, decision);
    await until('its end', () => paying.isOver(on));
    await Bun.sleep(20);
    expect({
      paid: paying.paid.length,
      stuck: await host.listStuckRuns(),
      more: isSettling(action) ? paying.runs - runs : undefined,
    }).toEqual({
      paid: PAID[action],
      stuck: [],
      more: isSettling(action) ? (action === 'abandon' ? 0 : 1) : undefined,
    });
  });

  it.each(
    rows.filter(({ kind, where }) => kind !== 'plain' && where === 'here'),
  )('counts once when two hosts hear it at once: %j', async ({ kind, action }) => {
    const paying = new Paying(kind, isSettling(action));
    const host = await paying.takenOver();
    const decision = decisionOf(action, (await paying.waiting(host)) ?? assert.fail());
    const other = paying.host();
    const said = await Promise.all([
      send(host, decision),
      send(other, decision),
    ]);
    // An answer that its call has gone on with is refused.
    expect(said.filter((one) => one !== 'taken' && one !== 'hold_refused')).toEqual([]);
    expect(said).toContain('taken');
    await until('its end', () => paying.isOver(host));
    await Bun.sleep(20);
    expect(paying.paid).toHaveLength(PAID[action]);
  });

  it.each(rows)('changes nothing once the turn is over: %j', async ({ kind, action, where }) => {
    const paying = new Paying(kind, isSettling(action));
    const host = await paying.takenOver();
    const decision = decisionOf(action, (await paying.waiting(host)) ?? assert.fail());
    expect(await send(host, decision)).toBe('taken');
    await until('its end', () => paying.isOver(host));
    await host.waitForIdle();
    const { runs } = paying;
    // An answer went with its turn. How the thread's last stuck turn was settled is still known.
    expect(await send(where === 'here' ? host : paying.host(), decision)).toBe(
      isSettling(action) ? 'taken' : 'hold_refused',
    );
    await Bun.sleep(20);
    expect(paying.runs).toBe(runs);
    expect(paying.paid).toHaveLength(PAID[action]);
  });

  it.each(
    rows.filter(({ action }) => isSettling(action)),
  )('is refused when it says something else: %j', async ({ kind, action, where }) => {
    const paying = new Paying(kind, true);
    const host = await paying.takenOver();
    await send(host, decisionOf(action, {}));
    const other = decisionOf(action === 'continue' ? 'abandon' : 'continue', {});
    expect(await send(where === 'here' ? host : paying.host(), other)).toBe('decision_refused');
    await until('its end', () => paying.isOver(host));
    expect(paying.paid).toHaveLength(PAID[action]);
  });
});

describe('a decision for a stop', () => {
  it.each([
    'plain',
    'swap',
    'guarded',
  ] as const)('settles no later one when it names it (%s)', async (kind) => {
    const paying = new Paying(kind, true);
    const host = await paying.takenOver();
    const first = (await paying.waiting(host)) ?? assert.fail();
    assert(first.questionId);
    const decision = decisionOf('continue', first);
    // It is stored, and its sender does not hear of it. The run after it stops anew.
    paying.failWrite(1, 'landed');
    expect(await send(host, decision)).not.toBe('taken');
    paying.writesWork();
    await paying.diesIn((next) => next.wake(THREAD));
    await paying.comesToRest(host);
    const second = (await paying.waiting(host)) ?? assert.fail();
    expect(second.questionId).not.toBe(first.questionId);
    expect(await send(host, decision)).toBe('taken');
    await Bun.sleep(20);
    expect(await host.listStuckRuns()).toHaveLength(1);
    expect(
      await send(
        host,
        decisionOf('abandon', {
          questionId: 'none',
        }),
      ),
    ).toBe('decision_refused');
    expect(await send(host, decisionOf('abandon', second))).toBe('taken');
    expect(await host.listStuckRuns()).toEqual([]);
  });
});

/** Where the turn has come to as the copy arrives. */
const PLACES: Record<
  string,
  (paying: Paying, host: AgentHarness, decision: DecisionItem) => Promise<void>
> = {
  'a run of it waits for a person': async (paying, host, decision) => {
    paying.asks = true;
    await send(host, decision);
    await until('the question', async () =>
      (await host.pending(THREAD)).some(({ name }) => name === 'ask'),
    );
  },
  'a host died in it': (paying, host, decision) =>
    paying.diesIn((next) => next.execute(decision, THREAD), host),
  'it is stuck once more': async (paying, host, decision) => {
    await paying.diesIn((next) => next.execute(decision, THREAD));
    await paying.comesToRest(host);
  },
  'it is over, and a newer one waits for a person': async (paying, host, decision) => {
    await send(host, decision);
    await until('its end', () => paying.isOver(host));
    paying.asks = true;
    await host.execute('again', THREAD);
    await until('the question', async () =>
      (await host.pending(THREAD)).some(({ name }) => name === 'ask'),
    );
  },
  'it is over, and a host died in a newer one': async (paying, host, decision) => {
    await send(host, decision);
    await until('its end', () => paying.isOver(host));
    await host.waitForIdle();
    await paying.diesIn((next) => next.execute('again', THREAD), host);
  },
};

describe('a message sent with a decision that is sent again', () => {
  it.each(
    (
      [
        'plain',
        'swap',
        'guarded',
      ] as const
    ).flatMap((kind) =>
      (
        [
          'continue',
          'restart',
          'allow',
        ] as const
      ).flatMap((action) =>
        Object.keys(PLACES)
          .filter((place) => action !== 'allow' || place !== 'it is stuck once more')
          .flatMap((place) =>
            (
              [
                'next-turn',
                'between-rounds',
                'next-item',
                'interrupt',
              ] as const
            ).map((deliveryMode) => ({
              kind,
              action,
              place,
              deliveryMode,
            })),
          ),
      ),
    ),
  )('takes no turn away: %j', async ({ kind, action, place, deliveryMode }) => {
    const paying = new Paying(kind, isSettling(action));
    const host = await paying.takenOver();
    const decision = decisionOf(action, (await paying.waiting(host)) ?? assert.fail());
    await (PLACES[place] ?? assert.fail())(paying, host, decision);
    if (open.includes(host)) {
      await (kind === 'plain' ? host.close() : host.waitForIdle());
    }
    const { executionId } = (await paying.record()).turn ?? assert.fail();
    const next = paying.host();
    const outcome = await next
      .execute(
        [
          decision,
          said('and this'),
        ],
        {
          ...THREAD,
          deliveryMode,
          messageId: 'extra',
        },
      )
      .then(() => 'taken', kindOf);
    await Bun.sleep(60);
    const { turn, done = [], steers = [] } = await paying.record();
    const isKept =
      turn?.executionId === executionId || done.some((one) => one.executionId === executionId);
    expect(isKept).toBe(true);
    const has = [
      ...steers.map(({ id }) => id),
      ...(turn?.messageIds ?? []),
      ...(turn?.takenSteers ?? []),
      ...done.flatMap((one) => [
        ...one.messageIds,
        ...(one.steers ?? []),
      ]),
    ].includes('extra');
    // One that is refused is not sent, and its sender knows.
    expect(has).toBe(outcome === 'taken');
    if (action !== 'allow') {
      expect(outcome).toBe('taken');
    }
  });
});

describe('a message sent with such a decision, beside a newer turn that another host runs', () => {
  /** A newer turn runs at one host, and the message waits for it at another. */
  async function besideNewer(kind: 'swap' | 'guarded', action: 'continue' | 'abandon') {
    const paying = new Paying(kind, true);
    const host = await paying.takenOver();
    const decision = decisionOf(action, (await paying.waiting(host)) ?? assert.fail());
    await send(host, decision);
    await until('its end', () => paying.isOver(host));
    await host.waitForIdle();
    const next = paying.host();
    const hold = Promise.withResolvers<void>();
    paying.holds = hold.promise;
    const paid = paying.paid.length;
    await host.execute('newer', {
      ...THREAD,
      messageId: 'newer',
    });
    await until('a payment', () => paying.paid.length > paid);
    await next.execute(
      [
        decision,
        said('and this'),
      ],
      {
        ...THREAD,
        messageId: 'extra',
      },
    );
    const { executionId } = (await paying.record()).turn ?? assert.fail();
    return {
      paying,
      host,
      next,
      executionId,
      letGo: hold.resolve,
    };
  }
  const cells = (
    [
      'swap',
      'guarded',
    ] as const
  ).flatMap((kind) =>
    (
      [
        'continue',
        'abandon',
      ] as const
    ).map((action) => ({
      kind,
      action,
    })),
  );

  it.each(cells)('leaves that turn alone when it is aborted: %j', async ({ kind, action }) => {
    const { paying, host, next, executionId, letGo } = await besideNewer(kind, action);
    await next.abort(THREAD);
    expect((await paying.record()).turn?.stopped).toBeUndefined();
    letGo();
    await host.waitForIdle();
    const { done = [] } = await paying.record();
    expect(done.find((one) => one.executionId === executionId)?.messageIds).toEqual([
      'newer',
    ]);
  });

  it.each(cells)('goes behind the turn after that one too, which its host dies in: %j', async ({
    kind,
    action,
  }) => {
    const { paying, host, letGo } = await besideNewer(kind, action);
    const paid = paying.paid.length;
    await host.execute('last', {
      ...THREAD,
      messageId: 'last',
    });
    // The first one ends, and the next one begins at the same host.
    paying.holds = undefined;
    await paying.diesIn(async () => letGo(), host);
    expect(paying.paid).toHaveLength(paid + 1);
    const ids = async (): Promise<string[]> => {
      const { turn, done = [] } = await paying.record();
      return [
        ...done.flatMap(({ messageIds }) => messageIds),
        ...(turn?.messageIds ?? []),
      ];
    };
    await until('the last turn to go on', async () => {
      const { turn } = await paying.record();
      return turn?.stuck !== undefined || (await ids()).includes('extra');
    });
    expect(await ids()).toContain('last');
  });
});

describe('a stuck turn that went without a decision', () => {
  it.each(
    (
      [
        'plain',
        'swap',
        'guarded',
      ] as const
    ).flatMap((kind) =>
      (
        [
          'abort',
          'interrupt',
        ] as const
      ).map((how) => ({
        kind,
        how,
      })),
    ),
  )('leaves nothing for a copy of an older decision: %j', async ({ kind, how }) => {
    const paying = new Paying(kind, true);
    const host = await paying.takenOver();
    const decision = decisionOf('continue', {});
    await paying.diesIn((next) => next.execute(decision, THREAD));
    await paying.comesToRest(host);
    if (how === 'abort') {
      await host.abort(THREAD);
    } else {
      await host.execute('another', {
        ...THREAD,
        deliveryMode: 'interrupt',
      });
    }
    await until('its end', () => paying.isOver(host));
    await host.waitForIdle();
    expect(await send(host, decision)).toBe('decision_refused');
    expect(await send(paying.host(), decision)).toBe('decision_refused');
  });
});
