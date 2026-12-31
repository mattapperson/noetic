import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { AcpAgent, AcpClientHost, AcpSession, ContextData } from '@noetic-tools/types';
import { AcpConnectError, isNoeticError } from '@noetic-tools/types';
import { z } from 'zod';
import {
  AgentHarness,
  createInMemoryStorage,
  createInMemorySubprocessAdapter,
  step,
  tool,
} from '../../src/index';
import { sleep } from '../_helpers';

const open: AgentHarness[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((h) => h.close()));
});

describe('acp_link_lost does not abort baseCtx', () => {
  it('leaves ctx.aborted false when a kept ACP link drops mid-prompt', async () => {
    const storage = createInMemoryStorage();
    const released: string[] = [];

    const agent: AcpAgent = {
      specificationVersion: 'acp-v1',
      agentId: 'link-drop',
      connect: async () => {
        const session: AcpSession = {
          sessionId: 's-1',
          availableCommands: [],
          fingerprint: 'fp-1',
          async prompt() {
            throw new AcpConnectError({
              agentId: 'link-drop',
              message: 'keeper socket dropped mid-prompt',
              gone: false,
            });
          },
          async cancel() {},
          async setMode() {},
          async setModel() {},
        };
        return {
          agentCapabilities: {},
          authMethods: [],
          protocolVersion: 1,
          reattach: {
            kind: 'fake-keeper',
            id: 'k-drop',
          },
          fingerprintFor: () => 'fp-1',
          async authenticate() {},
          newSession: async () => session,
          loadSession: async () => session,
          async detach() {
            released.push('detach');
          },
          async close() {
            released.push('close');
          },
        };
      },
    };

    const harness = new AgentHarness({
      name: 'link-lost-ctx',
      params: {},
      environment: {
        subprocess: createInMemorySubprocessAdapter(),
        storage: {
          adapter: storage,
        },
      },
    });
    open.push(harness);

    const ctx = harness.createContext();
    const error = await harness
      .run(
        step.acpAgent<ContextData, string, string>({
          id: 'code',
          agent,
          prompt: 'Go.',
        }),
        '',
        ctx,
      )
      .catch((e: unknown) => e);

    assert(isNoeticError(error));
    expect(error.noeticError.kind).toBe('acp_link_lost');
    expect(ctx.aborted).toBe(false);
    expect(ctx.abortReason).toBeUndefined();
    expect(released).toEqual([
      'detach',
    ]);
  });

  it('unbinds in-flight bridged tools immediately on acp_link_lost without aborting baseCtx', async () => {
    const storage = createInMemoryStorage();
    const toolStarted = Promise.withResolvers<void>();
    const finishTool = Promise.withResolvers<string>();
    let toolReplySettled = false;

    const agent: AcpAgent = {
      specificationVersion: 'acp-v1',
      agentId: 'link-drop-tool',
      connect: async ({ host }: { host: AcpClientHost }) => {
        const session: AcpSession = {
          sessionId: 's-2',
          availableCommands: [],
          fingerprint: 'fp-2',
          async prompt() {
            void host.tools
              ?.call({
                name: 'slow_op',
                args: {},
                signal: new AbortController().signal,
              })
              .then(() => {
                toolReplySettled = true;
              });
            await toolStarted.promise;
            throw new AcpConnectError({
              agentId: 'link-drop-tool',
              message: 'link lost while tool running',
              gone: false,
            });
          },
          async cancel() {},
          async setMode() {},
          async setModel() {},
        };
        return {
          agentCapabilities: {},
          authMethods: [],
          protocolVersion: 1,
          reattach: {
            kind: 'fake-keeper',
            id: 'k-drop-tool',
          },
          fingerprintFor: () => 'fp-2',
          async authenticate() {},
          newSession: async () => session,
          loadSession: async () => session,
          async detach() {},
          async close() {},
        };
      },
    };

    const harness = new AgentHarness({
      name: 'link-lost-tool',
      params: {},
      environment: {
        subprocess: createInMemorySubprocessAdapter(),
        storage: {
          adapter: storage,
        },
      },
    });
    open.push(harness);

    const ctx = harness.createContext();
    const run = harness
      .run(
        step.acpAgent<ContextData, string, string>({
          id: 'code',
          agent,
          prompt: 'Go.',
          tools: [
            tool({
              name: 'slow_op',
              description: 'Slow tool.',
              input: z.object({}),
              output: z.string(),
              execute: async () => {
                toolStarted.resolve();
                return await finishTool.promise;
              },
            }),
          ],
        }),
        '',
        ctx,
      )
      .catch((e: unknown) => e);

    const error = await Promise.race([
      run,
      sleep(2000).then(() => 'timed_out'),
    ]);
    assert(isNoeticError(error));
    expect(error.noeticError.kind).toBe('acp_link_lost');
    expect(ctx.aborted).toBe(false);
    expect(ctx.abortReason).toBeUndefined();

    // Even after the orphaned tool finishes, it must not answer the dropped link.
    finishTool.resolve('done');
    await sleep(30);
    expect(toolReplySettled).toBe(false);
  });

  it('cancels a held call when the agent is gone and no host can reach it again', async () => {
    const lost = Promise.withResolvers<void>();
    const agent: AcpAgent = {
      specificationVersion: 'acp-v1',
      agentId: 'gone',
      connect: async ({ host }: { host: AcpClientHost }) => {
        const session: AcpSession = {
          sessionId: 's-3',
          availableCommands: [],
          async prompt() {
            void host.tools?.call({
              name: 'gated',
              args: {},
              // The request itself stays open, as one over a dropped runner link does.
              signal: new AbortController().signal,
            });
            await lost.promise;
            throw new AcpConnectError({
              agentId: 'gone',
              message: 'the runner went away',
            });
          },
          async cancel() {},
          async setMode() {},
          async setModel() {},
        };
        return {
          agentCapabilities: {},
          authMethods: [],
          protocolVersion: 1,
          fingerprintFor: () => 'fp-3',
          async authenticate() {},
          newSession: async () => session,
          loadSession: async () => session,
          async close() {},
        };
      },
    };
    const harness = new AgentHarness({
      name: 'agent-gone',
      params: {},
      environment: {
        subprocess: createInMemorySubprocessAdapter(),
      },
    });
    open.push(harness);
    const ctx = harness.createContext();
    const held = () =>
      harness.pending({
        executionId: ctx.id,
      });
    const run = harness
      .run(
        step.acpAgent<ContextData, string, string>({
          id: 'code',
          agent,
          prompt: 'Go.',
          tools: [
            tool({
              name: 'gated',
              description: 'Asks first.',
              input: z.object({}),
              output: z.string(),
              needsApproval: true,
              execute: async () => 'ran',
            }),
          ],
        }),
        '',
        ctx,
      )
      .catch((e: unknown) => e);
    while ((await held()).length === 0) {
      await sleep(5);
    }
    lost.resolve();
    const error = await Promise.race([
      run,
      sleep(2000).then(() => 'timed_out'),
    ]);
    assert(isNoeticError(error));
    expect(error.noeticError.kind).toBe('acp_outcome_unknown');
    expect(await held()).toEqual([]);
  });
});
