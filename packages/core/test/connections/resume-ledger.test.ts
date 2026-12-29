// Resuming a run against connections (spec 35 § Durability), end to end through
// the real AgentHarness, registry and durable ledger: a replaced connection
// discards the ledger from the first step that used it, `harness.restore(id,
// { rerun })` lets an unsafe one run live, an undeclared determinism is unsafe,
// and a call whose long operation already started waits on that task.

import { describe, expect, test } from 'bun:test';
import assert from 'node:assert';
import type { ContextData, Determinism, Step } from '@noetic-tools/types';
import { isNoeticConfigError, isNoeticError, SteeringAction } from '@noetic-tools/types';
import { loop } from '../../src/builders/loop-builder';
import { runCode, step } from '../../src/builders/step-builders';
import { connection } from '../../src/connections/handle';
import type { InMemoryConnectionProvider } from '../../src/connections/in-memory-connection';
import {
  createInMemoryConnection,
  inMemoryRefusal,
} from '../../src/connections/in-memory-connection';
import type { ConnectionRuntime } from '../../src/connections/registry';
import { AgentHarness } from '../../src/harness/agent-harness';
import { pendingTasksOf } from '../../src/interpreter/connection-steps';
import { createCheckpointStore } from '../../src/runtime/durable/checkpoint-store';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { until } from '../../src/until/predicates';
import { harnessInternal } from '../../src/util/harness-internals';

function registryOf(harness: object): ConnectionRuntime | undefined {
  return harnessInternal<ConnectionRuntime>(harness, 'connectionRegistry');
}

//#region Helpers

type Storage = ReturnType<typeof createInMemoryStorage>;

interface Rig {
  /** `<instance>:<op>` for every call a connection received. */
  readonly calls: string[];
  readonly resets: string[];
  /** While true, `ui.tap` fails (as a crash mid-run would leave it). */
  failTap: boolean;
}

function determinism(replayPrefix: Determinism['replayPrefix']): Determinism {
  return {
    reset: replayPrefix === 'unsafe' ? 'none' : 'cheap',
    replayPrefix,
    time: 'wall',
    observation: 'exact',
    actions: 'reversible',
  };
}

function app(
  rig: Rig,
  instance: string,
  replay: Determinism['replayPrefix'] | undefined,
): InMemoryConnectionProvider {
  return createInMemoryConnection({
    instance,
    ...(replay
      ? {
          determinism: determinism(replay),
        }
      : {}),
    reset: () => {
      rig.resets.push(instance);
    },
    operations: {
      'ui.fill': {
        effects: true,
        run: () => {
          rig.calls.push(`${instance}:ui.fill`);
          return 'filled';
        },
      },
      'ui.tap': {
        effects: true,
        run: () => {
          rig.calls.push(`${instance}:ui.tap`);
          if (rig.failTap) {
            throw inMemoryRefusal('busy', 'The operation was refused before it ran.');
          }
          return 'tapped';
        },
      },
    },
  });
}

function harnessFor(storage: Storage, provider: InMemoryConnectionProvider): AgentHarness {
  return new AgentHarness({
    name: 'resume',
    params: {},
    connections: {
      app: provider,
    },
    environment: {
      storage: {
        adapter: storage,
        checkpointStore: createCheckpointStore({
          storage,
        }),
      },
    },
  });
}

/** `ui.fill` then `ui.tap`, as one loop pass (an array of steps runs in sequence). */
function sequence(): Step {
  return loop({
    id: 'flow',
    steps: [
      step.call({
        id: 'fill',
        connection: 'app',
        op: 'ui.fill',
      }),
      step.call({
        id: 'tap',
        connection: 'app',
        op: 'ui.tap',
      }),
    ],
    until: until.maxSteps(1),
  });
}

/** Runs once with `ui.tap` failing, leaving `ui.fill` recorded; returns the execution id. */
async function interrupted(
  storage: Storage,
  rig: Rig,
  provider: InMemoryConnectionProvider,
): Promise<string> {
  const harness = harnessFor(storage, provider);
  const ctx = harness.createContext();
  await harness.run(sequence(), '', ctx).catch(() => undefined);
  await harness.close();
  rig.failTap = false;
  return ctx.id;
}

async function rejected(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

function rootKind(error: unknown): string | undefined {
  let current = error;
  while (isNoeticError(current) && current.noeticError.kind === 'step_failed') {
    current = current.noeticError.cause;
  }
  return isNoeticError(current) ? current.noeticError.kind : undefined;
}

function newRig(): Rig {
  return {
    calls: [],
    resets: [],
    failTap: true,
  };
}

//#endregion

describe('resuming against connections', () => {
  test('the same instance replays recorded calls', async () => {
    const rig = newRig();
    const storage = createInMemoryStorage();
    const id = await interrupted(storage, rig, app(rig, 'one', 'free'));
    const harness = harnessFor(storage, app(rig, 'one', 'free'));
    const ctx = await harness.restore(id);
    assert(ctx);
    rig.calls.length = 0;
    expect(await harness.run(sequence(), '', ctx)).toBe('tapped');
    expect(rig.calls).toEqual([
      'one:ui.tap',
    ]);
    await harness.close();
  });

  test("a replaced 'free' connection discards the ledger from its first use: ui.fill runs live again", async () => {
    const rig = newRig();
    const storage = createInMemoryStorage();
    const id = await interrupted(storage, rig, app(rig, 'one', 'free'));
    const harness = harnessFor(storage, app(rig, 'two', 'free'));
    const ctx = await harness.restore(id);
    assert(ctx);
    rig.calls.length = 0;
    expect(await harness.run(sequence(), '', ctx)).toBe('tapped');
    expect(rig.calls).toEqual([
      'two:ui.fill',
      'two:ui.tap',
    ]);
    expect(rig.resets).toEqual([]);
    await harness.close();
  });

  test("a replaced 'costly' connection is reset once before running live", async () => {
    const rig = newRig();
    const storage = createInMemoryStorage();
    const id = await interrupted(storage, rig, app(rig, 'one', 'costly'));
    const harness = harnessFor(storage, app(rig, 'two', 'costly'));
    const ctx = await harness.restore(id);
    assert(ctx);
    rig.calls.length = 0;
    await harness.run(sequence(), '', ctx);
    expect(rig.resets).toEqual([
      'two',
    ]);
    expect(rig.calls).toEqual([
      'two:ui.fill',
      'two:ui.tap',
    ]);
    await harness.close();
  });

  test('a replaced connection that declares no determinism is unsafe: refused, nothing sent', async () => {
    const rig = newRig();
    const storage = createInMemoryStorage();
    const id = await interrupted(storage, rig, app(rig, 'one', undefined));
    const harness = harnessFor(storage, app(rig, 'two', undefined));
    const ctx = await harness.restore(id);
    assert(ctx);
    rig.calls.length = 0;
    const e = await rejected(harness.run(sequence(), '', ctx));
    expect(rootKind(e)).toBe('connection_resume_refused');
    expect(rig.calls).toEqual([]);
    await harness.close();
  });

  test("harness.restore(id, { rerun }) lets a replaced 'unsafe' connection run live from the discarded point", async () => {
    const rig = newRig();
    const storage = createInMemoryStorage();
    const id = await interrupted(storage, rig, app(rig, 'one', 'unsafe'));
    const harness = harnessFor(storage, app(rig, 'two', 'unsafe'));
    const refused = await harness.restore(id);
    assert(refused);
    expect(rootKind(await rejected(harness.run(sequence(), '', refused)))).toBe(
      'connection_resume_refused',
    );
    const ctx = await harness.restore(id, {
      rerun: [
        'app',
      ],
    });
    assert(ctx);
    rig.calls.length = 0;
    expect(await harness.run(sequence(), '', ctx)).toBe('tapped');
    expect(rig.calls).toEqual([
      'two:ui.fill',
      'two:ui.tap',
    ]);
    await harness.close();
  });
});

test('a leased turn wakes to recover a once receipt with the original key', async () => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const keys: string[] = [];
  let effect: string | undefined;
  const provider = createInMemoryConnection({
    instance: 'stable-provider',
    operations: {
      'ui.write': {
        effects: true,
        once: true,
        run: (_args, { idempotencyKey }) => {
          keys.push(idempotencyKey);
          if (effect) {
            return effect;
          }
          effect = 'receipt';
          throw new Error('the provider wrote the effect and lost its reply');
        },
      },
    },
  });
  const build = () =>
    new AgentHarness({
      name: 'once-recovery',
      params: {},
      agentGraph: runCode<ContextData, string, string>({
        id: 'flow',
        execute: async (_input, ctx) =>
          String(
            await ctx.harness.run(
              step.call({
                id: 'write',
                connection: 'app',
                op: 'ui.write',
              }),
              undefined,
              ctx,
            ),
          ),
      }),
      connections: {
        app: provider,
      },
      environment: {
        storage: {
          adapter: storage,
          lease: {
            cut: {
              delayMs: 0,
            },
          },
          park: {
            autoWake: false,
          },
        },
      },
    });
  const first = build();
  const second = build();
  const scope = {
    threadId: 'once',
  };
  try {
    await first.execute('go', {
      ...scope,
      messageId: 'message',
    });
    expect((await first.getAgentResponse(scope)).cut?.reason).toBe('connection_outcome_unknown');
    expect(await second.wake()).toEqual([
      'once',
    ]);
    expect((await second.getAgentResponse(scope)).text).toBe('receipt');
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  } finally {
    await Promise.all([
      first.close(),
      second.close(),
    ]);
  }
});

test('keeps a legacy write intent when the provider instance changed', async () => {
  const storage = createInMemoryStorage();
  let writes = 0;
  const provider = (instance: string) =>
    createInMemoryConnection({
      instance,
      determinism: determinism('free'),
      operations: {
        'ui.write': {
          effects: true,
          run: () => ++writes,
        },
      },
    });
  const first = harnessFor(storage, provider('old'));
  const ctx = first.createContext();
  const key = `execution:${ctx.id}:pending:/write#0`;
  await storage.set(key, {
    kind: 'call',
    stepId: 'write',
    connection: 'app',
    key: 'prior-write',
    identity: {
      surface: 'in-memory',
      instance: 'old',
    },
  });
  const second = harnessFor(storage, provider('new'));
  await first.checkpoint(ctx);
  const call = step.call({
    id: 'write',
    connection: 'app',
    op: 'ui.write',
  });
  const retry = await second.restore(ctx.id);
  assert(retry);
  expect(rootKind(await rejected(second.run(call, '', retry)))).toBe('connection_outcome_unknown');
  expect(writes).toBe(0);
  expect(await storage.get(key)).not.toBeNull();
});

describe('rerun allowances are scoped to the restored run', () => {
  test('a restore with rerun that never runs does not let a later plain restore drive the connection live', async () => {
    const rig = newRig();
    const storage = createInMemoryStorage();
    const id = await interrupted(storage, rig, app(rig, 'one', 'unsafe'));
    const harness = harnessFor(storage, app(rig, 'two', 'unsafe'));
    const unused = await harness.restore(id, {
      rerun: [
        'app',
      ],
    });
    assert(unused);
    expect(registryOf(harness)?.rerunAllowed(id, 'app')).toBe(false);
    const plain = await harness.restore(id);
    assert(plain);
    rig.calls.length = 0;
    expect(rootKind(await rejected(harness.run(sequence(), '', plain)))).toBe(
      'connection_resume_refused',
    );
    expect(rig.calls).toEqual([]);
    await harness.close();
  });

  test('a restore that finds nothing grants nothing', async () => {
    const rig = newRig();
    const storage = createInMemoryStorage();
    const harness = harnessFor(storage, app(rig, 'two', 'unsafe'));
    expect(
      await harness.restore('never-ran', {
        rerun: [
          'app',
        ],
      }),
    ).toBeNull();
    expect(registryOf(harness)?.rerunAllowed('never-ran', 'app')).toBe(false);
    await harness.close();
  });

  test('a run that fails before executing ends the allowance its restore granted', async () => {
    const rig = newRig();
    const storage = createInMemoryStorage();
    const id = await interrupted(storage, rig, app(rig, 'one', 'unsafe'));
    const harness = harnessFor(storage, app(rig, 'two', 'unsafe'));
    const ctx = await harness.restore(id, {
      rerun: [
        'app',
      ],
    });
    assert(ctx);
    // A root needing an operation the connection lacks fails negotiation before it executes.
    const unsatisfied = step.call({
      id: 'missing',
      connection: connection('app'),
      op: 'ui.missing',
    });
    const e = await rejected(harness.run(unsatisfied, '', ctx));
    assert(isNoeticConfigError(e));
    expect(e.code).toBe('CONNECTION_UNSATISFIED');
    rig.calls.length = 0;
    expect(rootKind(await rejected(harness.run(sequence(), '', ctx)))).toBe(
      'connection_resume_refused',
    );
    expect(rig.calls).toEqual([]);
    expect(registryOf(harness)?.rerunAllowed(id, 'app')).toBe(false);
    await harness.close();
  });

  test('the allowance holds while its run executes and ends with it', async () => {
    const rig = newRig();
    const storage = createInMemoryStorage();
    const id = await interrupted(storage, rig, app(rig, 'one', 'unsafe'));
    const harness = harnessFor(storage, app(rig, 'two', 'unsafe'));
    const ctx = await harness.restore(id, {
      rerun: [
        'app',
      ],
    });
    assert(ctx);
    let allowedDuring: boolean | undefined;
    const probed = loop({
      id: 'flow',
      steps: [
        step.call({
          id: 'fill',
          connection: 'app',
          op: 'ui.fill',
        }),
        step.call({
          id: 'tap',
          connection: 'app',
          op: 'ui.tap',
        }),
        runCode({
          id: 'probe',
          execute: async (input: unknown) => {
            allowedDuring = registryOf(harness)?.rerunAllowed(id, 'app');
            return input;
          },
        }),
      ],
      until: until.maxSteps(1),
    });
    rig.calls.length = 0;
    await harness.run(probed, '', ctx);
    expect(rig.calls).toEqual([
      'two:ui.fill',
      'two:ui.tap',
    ]);
    expect(allowedDuring).toBe(true);
    expect(registryOf(harness)?.rerunAllowed(id, 'app')).toBe(false);
    await harness.close();
  });
});

describe('resuming a long operation', () => {
  test('a call whose task already started waits on that task instead of sending again', async () => {
    let sent = 0;
    const provider = createInMemoryConnection({
      instance: 'device',
      operations: {
        'device.install': {
          effects: true,
          task: [
            {
              state: 'working',
            },
          ],
          run: () => {
            sent += 1;
            return 'installed';
          },
        },
      },
    });
    const storage = createInMemoryStorage();
    const harness = harnessFor(storage, provider);
    const started = await provider.connection.call(
      'device.install',
      {},
      {
        signal: new AbortController().signal,
        idempotencyKey: 'k',
      },
    );
    assert(started.status === 'task');
    const ctx = harness.createContext();
    await harness.checkpoint(ctx);
    await storage.set(`execution:${ctx.id}:pending:/install#0`, {
      kind: 'call',
      stepId: 'install',
      connection: 'app',
      key: 'k',
      identity: provider.connection.identity,
      taskId: started.taskId,
    });
    const replacement = harnessFor(storage, provider);
    const restored = await replacement.restore(ctx.id);
    assert(restored);
    const output = await replacement.run(
      step.call({
        id: 'install',
        connection: 'app',
        op: 'device.install',
      }),
      '',
      restored,
    );
    expect(output).toBe('installed');
    expect(provider.connection.calls).toHaveLength(1);
    expect(sent).toBe(1);
    await harness.close();
    await replacement.close();
  });
});

test('a guarded refusal leaves no unresolved write when approval is denied', async () => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  let writes = 0;
  let approvals = 0;
  const provider = createInMemoryConnection({
    instance: 'stable',
    operations: {
      'ui.write': {
        effects: true,
        run(_args, { confirmed }) {
          if (!confirmed) {
            throw inMemoryRefusal('guarded', 'Require approval.');
          }
          writes++;
          return 'written';
        },
      },
    },
  });
  const build = (allow: boolean) =>
    new AgentHarness({
      name: 'guarded-write',
      params: {},
      agentGraph: runCode<ContextData, string, string>({
        id: 'flow',
        execute: async (_input, ctx) =>
          String(
            await ctx.harness.run(
              step.call({
                id: 'write',
                connection: 'app',
                op: 'ui.write',
                execution: {
                  retry: {
                    maxAttempts: 2,
                    backoff: 'fixed',
                    initialDelay: 0,
                  },
                },
              }),
              undefined,
              ctx,
            ),
          ),
      }),
      connections: {
        app: provider,
      },
      approveToolCall: async () => ({
        action: allow || ++approvals > 1 ? SteeringAction.Allow : SteeringAction.Deny,
      }),
      environment: {
        storage: {
          adapter: storage,
        },
      },
    });
  const delivery = {
    threadId: 't',
    messageId: 'same',
  };
  const first = build(false);
  await first.execute('start', delivery);
  expect(rootKind(await rejected(first.getAgentResponse(delivery)))).toBe('steering_denied');
  expect(writes).toBe(0);
  expect(approvals).toBe(1);
  await first.close();
  const second = build(true);
  try {
    await second.execute('start', delivery);
    expect((await second.getAgentResponse(delivery)).text).toBe('written');
    expect(writes).toBe(1);
  } finally {
    await second.close();
  }
});

describe('step.call lasting-effect protection from annotations.destructiveHint', () => {
  test('treats destructiveHint: true as lasting: pending call refuses resume with connection_outcome_unknown', async () => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    let calls = 0;
    const provider = createInMemoryConnection({
      instance: 'mcp-1',
      operations: {
        delete_record: {
          annotations: {
            destructiveHint: true,
          },
          run() {
            calls++;
            if (calls === 1) {
              throw inMemoryRefusal('unavailable', 'Connection dropped after sending.');
            }
            return 'deleted';
          },
        },
      },
    });
    const call = step.call({
      id: 'del',
      connection: 'app',
      op: 'delete_record',
    });
    const first = harnessFor(storage, provider);
    const ctx = first.createContext();
    const firstErr = await first.run(call, '', ctx).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(isNoeticError(firstErr) && firstErr.noeticError.kind).toBe('connection_outcome_unknown');
    expect(calls).toBe(1);
    await first.close();

    const second = harnessFor(storage, provider);
    const restored = await second.restore(ctx.id);
    assert(restored);
    const resumeErr = await second.run(call, '', restored).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(isNoeticError(resumeErr) && resumeErr.noeticError.kind).toBe(
      'connection_outcome_unknown',
    );
    expect(calls).toBe(1);
    await second.close();
  });

  test.each([
    {
      label: 'destructiveHint: false',
      annotations: {
        destructiveHint: false,
      },
    },
    {
      label: 'readOnlyHint: true',
      annotations: {
        readOnlyHint: true,
      },
    },
    {
      label: 'no annotations',
      annotations: undefined,
    },
  ])('does not treat $label as lasting on step.call', async ({ annotations }) => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    let calls = 0;
    const provider = createInMemoryConnection({
      instance: 'mcp-2',
      operations: {
        fetch_item: {
          ...(annotations
            ? {
                annotations,
              }
            : {}),
          run() {
            calls++;
            if (calls === 1) {
              throw inMemoryRefusal('unavailable', 'Transient error.');
            }
            return 'ok';
          },
        },
      },
    });
    const call = step.call({
      id: 'fetch',
      connection: 'app',
      op: 'fetch_item',
    });
    const first = harnessFor(storage, provider);
    const ctx = first.createContext();
    const firstErr = await first.run(call, '', ctx).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(isNoeticError(firstErr) && firstErr.noeticError.kind).toBe('connection_failed');
    expect(calls).toBe(1);
    await first.close();

    const second = harnessFor(storage, provider);
    const restored = await second.restore(ctx.id);
    assert(restored);
    expect(await second.run(call, '', restored)).toBe('ok');
    expect(calls).toBe(2);
    await second.close();
  });

  test('marks a completed destructiveHint: true step.call as lasting across flow version changes', async () => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    let calls = 0;
    const provider = createInMemoryConnection({
      instance: 'mcp-3',
      operations: {
        purge: {
          annotations: {
            destructiveHint: true,
          },
          run() {
            calls++;
            return 'purged';
          },
        },
      },
    });
    const makeHarness = (version: string, failAfter: boolean, arg: string) =>
      new AgentHarness({
        name: 'ver',
        version,
        params: {},
        connections: {
          app: provider,
        },
        environment: {
          storage: {
            adapter: storage,
            checkpointStore: createCheckpointStore({
              storage,
            }),
          },
        },
        agentGraph: runCode<ContextData, string, string>({
          id: 'flow',
          execute: async (_input, ctx) => {
            await ctx.harness.run(
              step.call({
                id: 'purge',
                connection: 'app',
                op: 'purge',
                args: {
                  target: arg,
                },
              }),
              arg,
              ctx,
            );
            if (failAfter) {
              throw new Error('crash after purge');
            }
            return 'done';
          },
        }),
      });
    const delivery = {
      threadId: 't-ver',
      messageId: 'm-ver',
    };
    const v1 = makeHarness('v1', true, 'old');
    await v1.execute('go', delivery);
    await expect(v1.getAgentResponse(delivery)).rejects.toThrow('crash after purge');
    expect(calls).toBe(1);
    await v1.close();

    const v2 = makeHarness('v2', false, 'new');
    await v2.execute('go', delivery);
    const err = await v2.getAgentResponse(delivery).then(
      () => undefined,
      (error: unknown) => error,
    );
    assert(isNoeticError(err) && err.noeticError.kind === 'turn_stuck');
    expect(err.noeticError.from).toBe('v1');
    expect(err.noeticError.to).toBe('v2');
    expect(err.noeticError.reason).toBeUndefined();
    expect(calls).toBe(1);
    await v2.close();
  });

  test('treats outcome_unknown task failures as non-retryable connection_outcome_unknown and cancelled tasks as connection_failed', async () => {
    const storage = createInMemoryStorage();
    const provider = createInMemoryConnection({
      instance: 'mcp-4',
      operations: {
        ambiguousOp: {
          effects: true,
          task: [
            {
              state: 'working',
            },
          ],
          run() {
            throw inMemoryRefusal('outcome_unknown', 'state unconfirmed', {
              retryable: false,
              requiresReview: true,
            });
          },
        },
        cancelledOp: {
          effects: true,
          task: [
            {
              state: 'working',
            },
          ],
          run() {
            throw inMemoryRefusal('cancelled', 'cancelled by server');
          },
        },
      },
    });
    const harness = harnessFor(storage, provider);
    try {
      const ctx1 = harness.createContext();
      const err1 = await harness
        .run(
          step.call({
            id: 'ambiguous',
            connection: 'app',
            op: 'ambiguousOp',
          }),
          '',
          ctx1,
        )
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      assert(isNoeticError(err1) && err1.noeticError.kind === 'connection_outcome_unknown');
      expect(err1.noeticError.retry).toBeUndefined();
      // A task whose outcome is unknown is terminal and must not keep ParkWatchers polling it.
      expect(await pendingTasksOf(storage, ctx1.id)).toEqual([]);

      const ctx2 = harness.createContext();
      const err2 = await harness
        .run(
          step.call({
            id: 'cancelled',
            connection: 'app',
            op: 'cancelledOp',
          }),
          '',
          ctx2,
        )
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      assert(isNoeticError(err2) && err2.noeticError.kind === 'connection_failed');
      expect(err2.noeticError.error.code).toBe('cancelled');
    } finally {
      await harness.close();
    }
  });

  test('never auto-retries or silently resumes synchronous outcome_unknown even without static effects metadata or with once: true', async () => {
    const storage = createInMemoryStorage();
    let plainCalls = 0;
    let onceCalls = 0;
    const provider = createInMemoryConnection({
      instance: 'mcp-5',
      operations: {
        plainOp: {
          run() {
            plainCalls += 1;
            throw inMemoryRefusal('outcome_unknown', 'plain write unconfirmed', {
              retryable: false,
            });
          },
        },
        onceOp: {
          effects: true,
          once: true,
          run() {
            onceCalls += 1;
            throw inMemoryRefusal('outcome_unknown', 'once write unconfirmed', {
              retryable: false,
            });
          },
        },
      },
    });
    const first = harnessFor(storage, provider);
    const second = harnessFor(storage, provider);
    try {
      const plainStep = step.call({
        id: 'plain-unknown',
        connection: 'app',
        op: 'plainOp',
        execution: {
          retry: {
            maxAttempts: 3,
            backoff: 'fixed',
            initialDelay: 1,
          },
        },
      });
      const ctxPlain = first.createContext();
      const plainErr = await first.run(plainStep, '', ctxPlain).then(
        () => undefined,
        (error: unknown) => error,
      );
      assert(isNoeticError(plainErr) && plainErr.noeticError.kind === 'connection_outcome_unknown');
      expect(plainErr.noeticError.retry).toBeUndefined();
      expect(plainCalls).toBe(1);

      const restoredPlain = await second.restore(ctxPlain.id);
      assert(restoredPlain !== null);
      const plainResumeErr = await second.run(plainStep, '', restoredPlain).then(
        () => undefined,
        (error: unknown) => error,
      );
      assert(
        isNoeticError(plainResumeErr) &&
          plainResumeErr.noeticError.kind === 'connection_outcome_unknown',
      );
      expect(plainCalls).toBe(1);

      const onceStep = step.call({
        id: 'once-unknown',
        connection: 'app',
        op: 'onceOp',
        execution: {
          retry: {
            maxAttempts: 3,
            backoff: 'fixed',
            initialDelay: 1,
          },
        },
      });
      const ctxOnce = first.createContext();
      const onceErr = await first.run(onceStep, '', ctxOnce).then(
        () => undefined,
        (error: unknown) => error,
      );
      assert(isNoeticError(onceErr) && onceErr.noeticError.kind === 'connection_outcome_unknown');
      expect(onceErr.noeticError.retry).toBeUndefined();
      expect(onceCalls).toBe(1);

      const restoredOnce = await second.restore(ctxOnce.id);
      assert(restoredOnce !== null);
      const onceResumeErr = await second.run(onceStep, '', restoredOnce).then(
        () => undefined,
        (error: unknown) => error,
      );
      assert(
        isNoeticError(onceResumeErr) &&
          onceResumeErr.noeticError.kind === 'connection_outcome_unknown',
      );
      expect(onceCalls).toBe(1);
    } finally {
      await first.close();
      await second.close();
    }
  });
});
