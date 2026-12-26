/**
 * What still asks a person once the run on its root context has ended, and rightly so: a detached
 * spawn, and what the host does with that context itself (spec 23a § Steps that a tool runs).
 */

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { AgentHarnessContract, Context, ContextData, Step } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { z } from 'zod';
import { invokeTool, runCode } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import { execute } from '../../src/interpreter/execute';
import { STORAGES, storageOf, THREAD } from './_worker';

//#region Helpers

/** A person allows each question some time after it came. */
class Scene {
  readonly asked: string[] = [];
  payments = 0;
  /** What each detached spawn came to. */
  readonly detached: Promise<string>[] = [];
  readonly host: AgentHarness;
  readonly pay: Step<ContextData, unknown, string>;
  /** Starts a detached spawn that pays after `paysAfterMs`, and does not wait for it. */
  readonly launch: Step<ContextData, string, string>;
  readonly nothing = runCode<ContextData, string, string>({
    id: 'nothing',
    execute: async () => 'done',
  });

  constructor(kind: (typeof STORAGES)[number], paysAfterMs = 0) {
    this.pay = frameworkCast<Step<ContextData, unknown, string>>(
      invokeTool({
        id: 'pay',
        tool: tool({
          name: 'pay',
          description: 'pays',
          input: z.object({}),
          output: z.string(),
          needsApproval: true,
          execute: async () => {
            this.payments += 1;
            return 'paid';
          },
        }),
        args: {},
      }),
    );
    const later = runCode<ContextData, unknown, string>({
      id: 'later',
      execute: async (_input, ctx) => {
        await Bun.sleep(paysAfterMs);
        return ctx.harness.run(this.pay, {}, frameworkCast<Context>(ctx));
      },
    });
    this.launch = runCode<ContextData, string, string>({
      id: 'launch',
      execute: async (_input, ctx) => {
        const { harness } = frameworkCast<{
          harness: AgentHarness;
        }>(ctx);
        this.detached.push(harness.detachedSpawn(later, {}, frameworkCast<Context>(ctx)).await());
        // Long enough for a question that comes at once.
        await Bun.sleep(10);
        return 'launched';
      },
    });
    const adapter = storageOf(kind);
    this.host = new AgentHarness({
      name: 'host',
      params: {},
      agentGraph: this.launch,
      onHeld: async ({ name }) => {
        this.asked.push(name);
        await Bun.sleep(40);
        return {
          action: 'allow',
        };
      },
      ...(adapter && {
        environment: {
          storage: {
            adapter,
          },
        },
      }),
    });
  }
}

//#endregion

describe.each([
  ...STORAGES,
])('once the run on its context has ended (%s)', (kind) => {
  it('a detached spawn asks, and gets its answer', async () => {
    const scene = new Scene(kind, 60);
    await scene.host.run(scene.launch, '', scene.host.createContext());
    expect(scene.asked).toEqual([]);
    expect(await Promise.all(scene.detached)).toEqual([
      'paid',
    ]);
  });

  it('a detached spawn of a turn asks, and gets its answer', async () => {
    const scene = new Scene(kind, 100);
    await scene.host.execute('go', {
      ...THREAD,
      messageId: 'm-1',
    });
    await scene.host.waitForIdle();
    expect(scene.asked).toEqual([]);
    expect(await Promise.all(scene.detached)).toEqual([
      'paid',
    ]);
  });

  it('an answer that comes only then starts one call, and the next run asks for its own', async () => {
    const scene = new Scene(kind);
    const ctx = scene.host.createContext();
    await scene.host.run(scene.launch, '', ctx);
    await Promise.all(scene.detached);
    await scene.host.run(scene.launch, '', ctx);
    await Promise.all(scene.detached);
    expect(scene.asked).toHaveLength(2);
    expect(scene.payments).toBe(2);
  });

  it.each([
    {
      what: 'a step that is executed on that context',
      does: ({ pay }: Scene, ctx: Context) => execute(pay, {}, frameworkCast(ctx)),
      gives: 'paid',
    },
    {
      what: 'a run on a child of that context',
      does: ({ host, pay }: Scene, ctx: Context) =>
        host.run(
          pay,
          {},
          host.createContext({
            parent: ctx,
          }),
        ),
      gives: 'paid',
    },
    {
      what: "the host's own approve()",
      does: ({ host }: Scene, ctx: Context) => {
        const harness: AgentHarnessContract = host;
        assert(harness.approve);
        return harness
          .approve({
            toolName: 'plan',
            toolArgs: {},
            callId: 'plan-1',
            ctx,
          })
          .then(({ action }) => action);
      },
      gives: 'allow',
    },
  ])('$what asks', async ({ does, gives }) => {
    const scene = new Scene(kind);
    const ctx = scene.host.createContext();
    await scene.host.run(scene.nothing, '', ctx);
    expect(await does(scene, ctx)).toBe(gives);
    expect(scene.asked).toHaveLength(1);
  });
});
