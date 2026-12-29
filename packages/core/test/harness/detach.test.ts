import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type {
  AcpAgent,
  AcpSession,
  Connection,
  ConnectionProvider,
  ContextData,
  ContextLayer,
} from '@noetic-tools/types';
import { letsGoOfAgent } from '@noetic-tools/types';
import {
  AgentHarness,
  callModel,
  createInMemoryStorage,
  createInMemorySubprocessAdapter,
  step,
} from '../../src/index';
import { wasCut } from '../../src/interpreter/acp-resume';
import { TURN_CUT_ABORT } from '../../src/runtime/durable/parking';
import { makeMessage, sleep } from '../_helpers';

const open: AgentHarness[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((h) => h.close()));
});

describe('harness.detach(ctx)', () => {
  it('aborts with TURN_CUT_ABORT without rewriting the reason or persisting permanent cancellation', async () => {
    const storage = createInMemoryStorage();
    const events: string[] = [];
    const promptStarted = Promise.withResolvers<void>();
    const lifecycle: string[] = [];

    const layer: ContextLayer = {
      id: 'watch',
      slot: 10,
      scope: 'thread',
      budget: {
        min: 0,
        max: 1000,
      },
      hooks: {
        async onComplete({ outcome }) {
          lifecycle.push(`complete:${outcome}`);
          return undefined;
        },
        async dispose() {
          lifecycle.push('dispose');
        },
      },
    };

    const reattachHandle = {
      kind: 'fake-keeper',
      id: 'k-1',
    };

    let turnPromptCount = 0;
    let savedPromptId: string | undefined;
    const makeAgent = (collected?: string): AcpAgent => {
      const session: AcpSession = {
        sessionId: 'sess-1',
        availableCommands: [],
        fingerprint: 'fp-1',
        async prompt({ signal, promptId }) {
          turnPromptCount += 1;
          savedPromptId = promptId;
          promptStarted.resolve();
          await new Promise<void>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('detached')), {
              once: true,
            });
          });
          throw new Error('unreachable');
        },
        resumeTurn:
          collected === undefined
            ? undefined
            : async () => ({
                stopReason: 'end_turn',
                promptId: savedPromptId,
                items: [
                  makeMessage('assistant', collected),
                ],
                text: collected,
              }),
        async cancel() {
          events.push('session.cancel');
        },
        async setMode() {},
        async setModel() {},
      };
      return {
        specificationVersion: 'acp-v1',
        agentId: 'kept-agent',
        connect: async ({ reattach }) => ({
          agentCapabilities: {},
          authMethods: [],
          protocolVersion: 1,
          reattach: reattach ?? reattachHandle,
          fingerprintFor: () => 'fp-1',
          async authenticate() {},
          newSession: async () => session,
          loadSession: async () => session,
          attachSession: async () => session,
          async detach() {
            events.push('connection.detach');
          },
          async close() {
            events.push('connection.close');
          },
        }),
      };
    };

    const first = new AgentHarness({
      name: 'detach-test',
      params: {},
      contextLayers: [
        layer,
      ],
      environment: {
        subprocess: createInMemorySubprocessAdapter(),
        storage: {
          adapter: storage,
        },
      },
    });
    open.push(first);

    const acpStep = (agent: AcpAgent) =>
      step.acpAgent<ContextData, string, string>({
        id: 'work',
        agent,
        prompt: 'Do work.',
      });

    const ctx = first.createContext();
    const run = first.run(acpStep(makeAgent()), 'go', ctx).catch((e: unknown) => e);
    await Promise.race([
      promptStarted.promise,
      run.then((e) => {
        throw e;
      }),
    ]);

    first.detach(ctx);
    expect(ctx.aborted).toBe(true);
    expect(ctx.abortReason).toBe(TURN_CUT_ABORT);
    expect(wasCut(ctx)).toBe(true);
    expect(letsGoOfAgent(ctx.abortReason)).toBe(true);

    const error = await run;
    expect(error).toBeInstanceOf(Error);
    expect(events).toEqual([
      'connection.detach',
    ]);
    expect(lifecycle).toEqual([]);
    expect(turnPromptCount).toBe(1);

    // A second harness on the same storage can still restore and collect the kept session
    // (detach did NOT persist a permanent cancellation).
    const second = new AgentHarness({
      name: 'detach-test',
      params: {},
      environment: {
        subprocess: createInMemorySubprocessAdapter(),
        storage: {
          adapter: storage,
        },
      },
    });
    open.push(second);

    const restored = await second.restore(ctx.id);
    assert(restored !== null);
    const result = await second.run(acpStep(makeAgent('finished cleanly')), 'go', restored);
    expect(result).toBe('finished cleanly');
  });

  it('is an idempotent no-op on an already-aborted context', () => {
    const harness = new AgentHarness({
      name: 'detach-idempotent',
      params: {},
    });
    open.push(harness);
    const ctx = harness.createContext();
    ctx.abort('user stop');
    harness.detach(ctx);
    expect(ctx.abortReason).toBe('user stop');
  });

  it('leaves long-running connection tasks running when detaching', async () => {
    const taskStarted = Promise.withResolvers<void>();
    let cancelled = 0;

    const provider: ConnectionProvider = {
      async connect(): Promise<ReadonlyArray<Connection>> {
        const closed = new Promise<{
          reason: string;
        }>(() => undefined);
        return [
          {
            id: 'c1',
            identity: {
              surface: 'svc',
              instance: 'i1',
            },
            manifest: {
              profiles: {},
              extensions: {},
              operations: {
                deploy: {
                  name: 'deploy',
                  inputSchema: {
                    type: 'object',
                  },
                  effects: true,
                },
              },
              resources: {},
              events: {},
              senses: {},
            },
            async call() {
              return {
                status: 'task',
                taskId: 'task-1',
              };
            },
            async read() {
              return null;
            },
            listen() {
              throw new Error('unused');
            },
            tasks: {
              async get(taskId) {
                return {
                  taskId,
                  state: 'working',
                };
              },
              async result(_taskId, { signal }) {
                taskStarted.resolve();
                return await new Promise((_resolve, reject) => {
                  signal.addEventListener('abort', () => reject(new Error('aborted')), {
                    once: true,
                  });
                });
              },
              async cancel() {
                cancelled += 1;
              },
              async respond() {},
            },
            onChange: () => () => {},
            closed,
            async release() {},
          },
        ];
      },
    };

    const harness = new AgentHarness({
      name: 'detach-task',
      params: {},
      connections: {
        svc: provider,
      },
    });
    open.push(harness);

    const ctx = harness.createContext();
    const run = harness
      .run(
        step.call({
          id: 'deploy',
          connection: 'svc',
          op: 'deploy',
        }),
        '',
        ctx,
      )
      .catch((e: unknown) => e);
    await taskStarted.promise;
    await sleep(10);

    harness.detach(ctx);
    await run;
    expect(cancelled).toBe(0);
  });

  it('ends an active drain without persisting permanent cancellation or running abort teardown', async () => {
    const storage = createInMemoryStorage();
    const modelStarted = Promise.withResolvers<void>();
    const lifecycle: string[] = [];
    const layer: ContextLayer = {
      id: 'drain-watch',
      slot: 10,
      scope: 'thread',
      budget: {
        min: 0,
        max: 1000,
      },
      hooks: {
        async onComplete({ outcome }) {
          lifecycle.push(`complete:${outcome}`);
          return undefined;
        },
        async dispose() {
          lifecycle.push('dispose');
        },
      },
    };
    const harness = new AgentHarness({
      name: 'detach-during-drain',
      params: {},
      contextLayers: [
        layer,
      ],
      environment: {
        storage: {
          adapter: storage,
        },
      },
      _testCallModel: async ({ signal }) => {
        modelStarted.resolve();
        await new Promise<void>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('model detached')), {
            once: true,
          });
        });
        throw new Error('unreachable');
      },
    });
    open.push(harness);

    const ask = callModel({
      id: 'ask',
      model: 'test/model',
    });

    const ctx = harness.createContext();
    const run = harness.run(ask, 'go', ctx).catch((e: unknown) => e);
    await modelStarted.promise;

    const draining = harness.cancel(ctx, {
      reason: 'graceful',
      drainMs: 5000,
    });
    await sleep(10);
    expect(
      harness.getStatus({
        executionId: ctx.id,
      }).kind,
    ).toBe('draining');
    expect(ctx.aborted).toBe(false);

    const startedAt = Date.now();
    harness.detach(ctx);
    expect(ctx.abortReason).toBe(TURN_CUT_ABORT);

    const report = await draining;
    await run;

    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(report?.reason).toBe('stopped');
    expect(lifecycle).toEqual([]);

    const second = new AgentHarness({
      name: 'detach-during-drain',
      params: {},
      environment: {
        storage: {
          adapter: storage,
        },
      },
      _testCallModel: async () => ({
        items: [
          makeMessage('assistant', 'resumed cleanly'),
        ],
        usage: {
          inputTokens: 1,
          outputTokens: 1,
        },
      }),
    });
    open.push(second);

    const restored = await second.restore(ctx.id);
    assert(restored !== null);
    expect(await second.run(ask, 'go', restored)).toBe('resumed cleanly');
  });
});
