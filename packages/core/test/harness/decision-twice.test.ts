/**
 * A decision that is delivered twice answers one question, whatever is asked under the same id
 * since (spec 08 § Held tool calls).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type {
  ContextData,
  HeldCall,
  HeldResolution,
  Step,
  StorageAdapter,
} from '@noetic-tools/types';
import { isNoeticError } from '@noetic-tools/types';
import { z } from 'zod';
import { inParallel } from '../../src/builders/control-flow-builders';
import { invokeTool, runCode } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import type { AgentHarnessOpts } from '../../src/harness/harness-options';
import { HeldCalls, heldArgsHash } from '../../src/runtime/held-calls';
import { heldCallOf } from '../../src/runtime/path-records';
import { askTwiceForA, LEASED, stopServers, twoHolds } from './_two-holds';
import { leaseElsewhere, STORAGES, storageOf, THREAD } from './_worker';

//#region Fixtures

type Flow = Step<ContextData, string, string>;
type Pay = () => Promise<string>;

const open: AgentHarness[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((host) => host.close()));
  stopServers();
});

const RETRY = {
  retry: {
    maxAttempts: 2,
    initialDelay: 0,
    backoff: 'fixed',
  },
} as const;

/** A step whose tool fails the first time, and which a person approves. */
const paying = (pay: Pay): Flow =>
  invokeTool({
    id: 'pay',
    tool: tool({
      name: 'pay',
      description: 'Pays',
      input: z.string(),
      output: z.string(),
      needsApproval: true,
      execute: pay,
    }),
  });

/** Flows that ask twice under one id. The first payment fails in the last two. */
const FLOWS: Record<string, (pay: Pay) => Flow> = {
  'a body that approves two payments': (pay) =>
    runCode({
      id: 'both',
      execute: async (_input, ctx) => {
        const { approve } = ctx.harness;
        assert(approve);
        for (let i = 0; i < 2; i += 1) {
          await approve.call(ctx.harness, {
            toolName: 'pay',
            toolArgs: '',
            callId: 'own',
            ctx,
          });
          await pay().catch(() => undefined);
        }
        return 'paid';
      },
    }),
  'a step that is retried': (pay) => ({
    ...paying(pay),
    execution: RETRY,
  }),
  'a path that runs again': (pay) =>
    inParallel({
      id: 'graph',
      mode: 'settle',
      onFailure: 'hold',
      paths: [
        runCode({
          id: 'pay',
          execute: pay,
        }),
      ],
      merge: ([paid]) => (paid?.status === 'fulfilled' && paid.value) || 'failed',
    }),
};

interface HostOptions
  extends Pick<AgentHarnessOpts, 'approveToolCall' | 'onHeld' | 'onHeldFailed'> {
  readonly graceMs?: number;
}

function hostOn(
  flow: Flow,
  storage: StorageAdapter | undefined,
  { graceMs = 6e4, ...asks }: HostOptions = {},
): AgentHarness {
  const host = new AgentHarness({
    name: 'twice',
    params: {},
    agentGraph: flow,
    ...asks,
    ...(storage && {
      environment: {
        storage: {
          adapter: storage,
          park: {
            graceMs,
            autoWake: false,
          },
        },
      },
    }),
  });
  open.push(host);
  return host;
}

/** The question that is open once `isAsked` holds. */
async function question(
  host: AgentHarness,
  isAsked: (call: HeldCall) => boolean = () => true,
): Promise<HeldCall> {
  for (let i = 0; i < 1000; i += 1) {
    const [call] = await host.pending(THREAD);
    if (call && isAsked(call)) {
      return call;
    }
    await Bun.sleep(1);
  }
  throw new Error('nothing was asked');
}

const allow = (host: AgentHarness, call: Pick<HeldCall, 'callId' | 'questionId'>): Promise<void> =>
  host.execute(
    {
      type: 'noetic:decision',
      callId: call.callId,
      questionId: call.questionId,
      action: 'allow',
    },
    THREAD,
  );

/** Takes away what releases before `questionId` did not store. */
async function withoutNames(storage: StorageAdapter): Promise<void> {
  const held = (await storage.list('execution:')).filter((key) => key.includes(':held:'));
  assert(held.length > 0);
  for (const key of held) {
    const { nonce: _nonce, ...record } = z.looseObject({}).parse(await storage.get(key));
    await storage.set(key, record);
  }
}

/** One path of an execution, which fails and is decided on. */
function heldPath(storage: StorageAdapter) {
  const holds = new HeldCalls(storage, Date.now);
  return {
    paths: holds.paths,
    fail: (nonce: string) =>
      holds.paths.change('e', 'p', () => ({
        callId: 'p',
        id: 'build',
        graph: 'g',
        parallel: 'g',
        dependsOn: [],
        index: 0,
        nonce,
        attempt: 1,
        state: 'held',
      })),
    allow: async () => {
      await holds.resolve('e', {
        callId: 'p',
        resolution: {
          action: 'allow',
        },
      });
    },
  };
}

/** Why the decision was refused. */
async function refusal(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    assert(isNoeticError(error) && error.noeticError.kind === 'hold_refused', String(error));
    return error.noeticError.reason;
  }
  throw new Error('the decision was taken');
}

//#endregion

describe('a decision that comes twice', () => {
  const cells = Object.keys(FLOWS).flatMap((flow) =>
    STORAGES.flatMap((storage) =>
      [
        true,
        false,
      ].map((isNamed) => ({
        flow,
        storage,
        isNamed,
      })),
    ),
  );
  it.each(cells)('leaves the second question open: %j', async ({ flow, storage, isNamed }) => {
    let runs = 0;
    const isPath = flow === 'a path that runs again';
    const make = FLOWS[flow];
    assert(make);
    const host = hostOn(
      make(async () => {
        runs += 1;
        // A path asks only once it failed, so it fails twice.
        if (runs <= (isPath ? 2 : 1)) {
          throw new Error('no money');
        }
        return 'paid';
      }),
      storageOf(storage),
    );
    const before = isPath ? 1 : 0;
    await host.execute('go', THREAD);
    const first = await question(host);
    const decision = isNamed
      ? first
      : {
          callId: first.callId,
        };
    await allow(host, decision);
    const second = await question(host, () => runs === before + 1);
    // Each question of a body has an id of its own. So has each try of a step, without records.
    const isShared =
      flow === 'a path that runs again' ||
      (flow === 'a step that is retried' && storage !== 'none');
    expect(second.callId === first.callId).toBe(isShared);
    expect(runs).toBe(before + 1);

    if (flow === 'a body that approves two payments') {
      // Refused, or a no-op while the first question is on record: it is not the second's.
      await allow(host, decision).catch(() => undefined);
    } else {
      await refusal(allow(host, decision));
    }
    await Bun.sleep(5);
    expect(await host.pending(THREAD)).toEqual([
      second,
    ]);
    expect(runs).toBe(before + 1);

    await allow(host, second);
    // Once more for the question that was just answered: nothing happens.
    await allow(host, second).catch(() => undefined);
    await host.waitForIdle();
    expect((await host.getAgentResponse(THREAD)).text).toBe('paid');
    expect(runs).toBe(before + 2);
  });

  it.each([
    'swap',
    'guarded',
  ] as const)('leaves it open on another host too (%s)', async (kind) => {
    const storage = storageOf(kind);
    let runs = 0;
    const flow = FLOWS['a body that approves two payments']?.(async () => {
      runs += 1;
      return 'paid';
    });
    assert(flow);
    const host = hostOn(flow, storage, {
      graceMs: 0,
    });
    await host.execute('go', THREAD);
    const first = await question(host);
    await allow(host, first);
    const second = await question(host, () => runs === 1);
    await host.getAgentResponse(THREAD);
    await host.close();
    await leaseElsewhere(storage, 0);
    const next = hostOn(flow, storage, {
      graceMs: 0,
    });
    for (const copy of [
      first,
      {
        callId: first.callId,
      },
    ]) {
      await allow(next, copy).catch(() => undefined);
    }
    expect(await next.pending(THREAD)).toMatchObject([
      {
        questionId: second.questionId,
      },
    ]);
    expect(runs).toBe(1);
    await allow(next, second);
    await next.waitForIdle();
    expect(runs).toBeGreaterThan(1);
  });

  it('answers nothing in a turn that runs again from the top', async () => {
    for (const kind of STORAGES) {
      const holds = new HeldCalls(storageOf(kind) ?? storageOf('swap'), Date.now);
      const ask = () =>
        holds.open('e', {
          callId: 'a',
          name: 'pay',
          args: '',
          argsHash: heldArgsHash('pay', ''),
          reason: 'approval',
        });
      const fail = () =>
        holds.paths.change('e', 'p', (prior) => ({
          ...prior,
          callId: 'p',
          id: 'build',
          graph: 'g',
          parallel: 'g',
          dependsOn: [],
          index: 0,
          nonce: crypto.randomUUID(),
          attempt: 0,
          state: 'held',
        }));
      const yes = (callId: string) =>
        holds.resolve('e', {
          callId,
          resolution: {
            action: 'allow',
          },
        });
      await ask();
      await fail();
      await yes('a');
      await yes('p');
      await holds.restart('e', async () => undefined);
      await ask();
      await fail();
      await refusal(yes('a'));
      await refusal(yes('p'));
      expect((await holds.load('e', 'a'))?.resolution).toBeUndefined();
      expect((await holds.paths.load('e', 'p'))?.state).toBe('held');
    }
  });
});

describe('a decision that names no question', () => {
  it('still answers a second one, unless it repeats the answer to the first', async () => {
    const holds = new HeldCalls(storageOf('swap'), Date.now);
    const ask = (args: string) =>
      holds.open('e', {
        callId: 'a',
        name: 'pay',
        args,
        argsHash: heldArgsHash('pay', args),
        reason: 'approval',
      });
    const answer = (action: 'allow' | 'deny', args?: string) =>
      holds.resolve('e', {
        callId: 'a',
        ...(args !== undefined && {
          argsHash: heldArgsHash('pay', args),
        }),
        resolution: {
          action,
        },
      });
    await ask('one');
    await answer('allow');
    await ask('two');
    expect(await refusal(answer('allow'))).toContain('questionId');
    // The arguments tell it from the first answer, which was for others.
    await answer('allow', 'two');
    await ask('three');
    await answer('deny');
    expect((await holds.load('e', 'a'))?.resolution?.action).toBe('deny');
  });
});

describe('a host that has shown one question', () => {
  it.each([
    'swap',
    'guarded',
  ] as const)('shows the next one, though another host settled the first (%s)', async (kind) => {
    const storage = storageOf(kind);
    let runs = 0;
    const flow = FLOWS['a step that is retried']?.(async () => {
      runs += 1;
      if (runs === 1) {
        throw new Error('no money');
      }
      return 'paid';
    });
    assert(flow);
    const gone: boolean[] = [];
    const answers = [
      Promise.withResolvers<HeldResolution>(),
      Promise.withResolvers<HeldResolution>(),
    ];
    const failed: unknown[] = [];
    const host = hostOn(flow, storage, {
      graceMs: 0,
      onHeld: (_call, { signal }) => {
        const at = gone.push(false) - 1;
        signal.addEventListener('abort', () => {
          gone[at] = true;
        });
        return answers[at]?.promise;
      },
      onHeldFailed: (_call, { error }) => {
        failed.push(error);
      },
    });
    await host.execute('go', THREAD);
    const first = await question(host);
    await host.getAgentResponse(THREAD);
    const other = hostOn(flow, storage, {
      graceMs: 0,
    });
    await allow(other, first);
    await question(other, () => runs === 1);
    await other.waitForIdle();
    await other.close();
    await leaseElsewhere(storage, 0);

    await host.wake(THREAD);
    for (let i = 0; i < 400 && gone.length < 2; i += 1) {
      await Bun.sleep(10);
    }
    expect(gone).toEqual([
      true,
      false,
    ]);
    const yes: HeldResolution = {
      action: 'allow',
    };
    // It comes too late, and answers nothing.
    answers[0]?.resolve(yes);
    await Bun.sleep(5);
    expect(runs).toBe(1);
    answers[1]?.resolve(yes);
    for (let i = 0; i < 400 && runs < 2; i += 1) {
      await Bun.sleep(5);
    }
    await host.waitForIdle();
    expect(runs).toBe(2);
    expect(failed).toEqual([]);
  }, 2e4);
});

describe('calls that ask at once under one id', () => {
  const cells = STORAGES.flatMap((storage) => [
    {
      storage,
      args: [
        'one',
        'one',
      ],
    },
    {
      storage,
      args: [
        'one',
        'two',
        'three',
      ],
    },
  ]);
  it.each(cells)('each get the answer to a question that was shown: %j', async ({
    storage,
    args,
  }) => {
    const over: string[] = [];
    const shown: (string | undefined)[] = [];
    const flow = runCode<ContextData, string, string>({
      id: 'both',
      execute: async (_input, ctx) => {
        await Promise.all(
          args.map(async (toolArgs) => {
            const { approve } = ctx.harness;
            assert(approve);
            const { action } = await approve.call(ctx.harness, {
              toolName: 'pay',
              toolArgs,
              callId: 'own',
              ctx,
            });
            over.push(`${toolArgs} ${action}`);
          }),
        );
        return 'paid';
      },
    });
    const host = hostOn(flow, storageOf(storage), {
      approveToolCall: async ({ questionId }) => {
        shown.push(questionId);
        return {
          action: 'hold',
        };
      },
    });
    await host.execute('go', THREAD);
    const answered: (string | undefined)[] = [];
    for (let i = 0; i < args.length; i += 1) {
      const call = await question(host, () => over.length === i);
      answered.push(call.questionId);
      await allow(host, call);
    }
    await host.waitForIdle();
    expect((await host.getAgentResponse(THREAD)).text).toBe('paid');
    expect(over.toSorted()).toEqual(args.map((one) => `${one} allow`).toSorted());
    // No card is left that nobody can answer.
    expect(shown).toEqual(answered);
    expect(await host.pending(THREAD)).toEqual([]);
  });
});

describe('a decision that names a call id alone', () => {
  it.each([
    'swap',
    'guarded',
  ] as const)('answers a call that an earlier release held (%s)', async (kind) => {
    const storage = storageOf(kind);
    let runs = 0;
    const flow = paying(async () => {
      runs += 1;
      return 'paid';
    });
    const old = hostOn(flow, storage, {
      graceMs: 0,
    });
    await old.execute('go', THREAD);
    await old.getAgentResponse(THREAD);
    await old.close();
    await withoutNames(storage);

    const host = hostOn(flow, storage, {
      graceMs: 0,
    });
    const call = await question(host);
    expect(call.questionId).toBeUndefined();
    await allow(host, {
      callId: call.callId,
    });
    await host.waitForIdle();
    expect((await host.getAgentResponse(THREAD)).text).toBe('paid');
    expect(runs).toBe(1);
  });

  it.each(LEASED)('is told what it lacks when a model uses the id again ($kind)', async ({
    make,
  }) => {
    const { runs, open: openOn } = twoHolds(undefined, askTwiceForA);
    const host = openOn(make(), 6e4);
    const byCallId = (): Promise<void> =>
      allow(host, {
        callId: 'call_a',
      });
    await host.execute('go', THREAD);
    await question(host);
    await byCallId();
    const second = await question(host, () => runs.length === 1);
    expect(second.callId).toBe('call_a');
    expect(await refusal(byCallId())).toContain('give the questionId');
    expect(await host.pending(THREAD)).toEqual([
      second,
    ]);
    expect(runs).toEqual([
      'a',
    ]);
    await allow(host, second);
    await host.waitForIdle();
    expect(runs).toEqual([
      'a',
      'a',
    ]);
    await host.close();
  });
});

describe('a decision that names some question', () => {
  it('is refused by a call that an earlier release held, which has no name', async () => {
    const storage = storageOf('swap');
    const holds = new HeldCalls(storage, Date.now);
    await holds.open('e', {
      callId: 'a',
      name: 'pay',
      args: '',
      argsHash: heldArgsHash('pay', ''),
      reason: 'approval',
    });
    const { nonce, ...record } = z.looseObject({}).parse(await storage.get('execution:e:held:a'));
    expect(nonce).toBeString();
    await storage.set('execution:e:held:a', record);
    await refusal(
      holds.resolve('e', {
        callId: 'a',
        questionId: 'another',
        resolution: {
          action: 'allow',
        },
      }),
    );
    expect((await holds.load('e', 'a'))?.resolution).toBeUndefined();
  });
});

describe('a path that an earlier release was told about', () => {
  it.each([
    'plain',
    'swap',
  ] as const)('takes no copy of that for its next failure (%s)', async (kind) => {
    const storage = storageOf(kind);
    let isOld = true;
    // That release noted the decision, but kept no list of them.
    const asOld = (value: unknown): unknown => {
      const { data } = z.looseObject({}).safeParse(value);
      const { given: _given, ...rest } = data ?? {};
      return isOld && data ? rest : value;
    };
    const { swap } = storage;
    const old: StorageAdapter = {
      ...storage,
      set: (key, value) => storage.set(key, asOld(value)),
      ...(swap && {
        swap: (key, before, next) => swap(key, before, asOld(next)),
      }),
      swapGuarded: undefined,
    };
    let runs = 0;
    const upgraded = Promise.withResolvers<void>();
    const flow = FLOWS['a path that runs again']?.(async () => {
      runs += 1;
      if (runs === 2) {
        await upgraded.promise;
      }
      throw new Error('no money');
    });
    assert(flow);
    const host = hostOn(flow, old);
    await host.execute('go', THREAD);
    const { callId } = await question(host);
    await allow(host, {
      callId,
    });
    for (let i = 0; i < 400 && runs < 2; i += 1) {
      await Bun.sleep(1);
    }
    isOld = false;
    upgraded.resolve();
    await question(host);
    expect(
      await refusal(
        allow(host, {
          callId,
        }),
      ),
    ).toContain('give the questionId');
    expect(runs).toBe(2);
  });
});

describe('what earlier questions were answered', () => {
  it('is kept up to a limit, and from there on each decision has to name its question', async () => {
    const storage = storageOf('swap');
    const holds = new HeldCalls(storage, Date.now);
    const fail = (attempt: number) =>
      holds.paths.change('e', 'p', (prior) => ({
        ...prior,
        callId: 'p',
        id: 'build',
        graph: 'g',
        parallel: 'g',
        dependsOn: [],
        index: 0,
        nonce: 'n',
        attempt,
        state: 'held',
        decided: undefined,
      }));
    for (let i = 0; i < 40; i += 1) {
      const { nonce } = await holds.open('e', {
        callId: 'a',
        name: 'ask',
        args: i,
        argsHash: heldArgsHash('ask', i),
        reason: 'result',
      });
      const path = await fail(i);
      assert(path);
      for (const [callId, questionId] of [
        [
          'a',
          nonce,
        ],
        [
          'p',
          heldCallOf(path).questionId,
        ],
      ] as const) {
        const answer = {
          callId,
          resolution: {
            output: i,
          },
        };
        if (i >= 32) {
          expect(await refusal(holds.resolve('e', answer))).toContain('give the questionId');
        }
        await holds.resolve('e', {
          ...answer,
          questionId,
        });
      }
    }
    expect((await holds.load('e', 'a'))?.earlier).toHaveLength(32);
    expect(await storage.get('execution:e:path:p')).toMatchObject({
      given: {
        length: 32,
      },
    });
  });

  it.each([
    'plain',
    'swap',
    'guarded',
  ] as const)('is gone once the turn ends (%s)', async (kind) => {
    const storage = storageOf(kind);
    const flow = FLOWS['a step that is retried']?.(async () => {
      if ((await storage.list('execution:')).some((key) => key.includes(':seen'))) {
        return 'paid';
      }
      await storage.set('execution:other:seen', true);
      throw new Error('no money');
    });
    assert(flow);
    const host = hostOn(flow, storage);
    await host.execute('go', THREAD);
    const first = await question(host);
    await allow(host, first);
    await allow(host, await question(host, ({ questionId }) => questionId !== first.questionId));
    await host.waitForIdle();
    expect((await host.getAgentResponse(THREAD)).text).toBe('paid');
    expect((await storage.list('execution:')).filter((key) => key.includes(':held:'))).toEqual([]);
  });
});

describe('a path that is forgotten and then made again in one execution', () => {
  it.each([
    'plain',
    'swap',
    'guarded',
  ] as const)('takes no copy of what was decided before (%s)', async (kind) => {
    const { paths, ...holds } = heldPath(storageOf(kind));
    await holds.fail('first');
    await holds.allow();
    expect(await paths.clearIf('e', 'p', () => true)).toBe(true);
    await holds.fail('second');
    expect(await refusal(holds.allow())).toContain('give the questionId');
  });
});

describe('the name of a question', () => {
  it('is the same for the approver, the onHeld handler and pending()', async () => {
    const named: (string | undefined)[] = [];
    const host = new AgentHarness({
      name: 'named',
      params: {},
      agentGraph: paying(async () => 'paid'),
      approveToolCall: async ({ questionId }) => {
        named.push(questionId);
        return {
          action: 'hold',
        };
      },
      onHeld: async ({ questionId }) => {
        named.push(questionId);
        return undefined;
      },
    });
    open.push(host);
    await host.execute('go', THREAD);
    named.push((await question(host)).questionId);
    expect(named).toHaveLength(3);
    expect(new Set(named).size).toBe(1);
    expect(named[0]).toBeString();
    await allow(host, await question(host));
    await host.waitForIdle();
  });
});
