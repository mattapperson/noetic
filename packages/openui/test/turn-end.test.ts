/** The stream of a prompt whose turn a real `AgentHarness` runs: it ends as that turn does. */

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { Context, StorageAdapter } from '@noetic-tools/core';
import { AgentHarness, createInMemoryStorage, invokeTool, runCode, tool } from '@noetic-tools/core';
import { z } from 'zod';
import { openUiSurface } from '../src/layer/surface';
import { parseSseFrame } from '../src/server/client';
import { serveOpenUi } from '../src/server/serve';
import { testLibrary } from './_helpers';

const THREAD = {
  threadId: 't',
};

const pay = tool({
  name: 'pay',
  description: 'Pays.',
  input: z.object({}),
  output: z.string(),
  needsApproval: true,
  execute: async () => 'paid',
});

/** Whether the message the turn is to answer has `text`. A session's flow is run with no input. */
const says = (ctx: Context, text: string): boolean =>
  JSON.stringify(ctx.itemLog.items.at(-1)).includes(text);

function serve(
  run: (ctx: Context) => Promise<string>,
  storage: StorageAdapter = createInMemoryStorage({
    swap: true,
  }),
) {
  let runs = 0;
  const harness = new AgentHarness({
    name: 'ui',
    params: {},
    tools: [
      pay,
    ],
    agentGraph: runCode({
      id: 'work',
      execute: (_input: string, ctx): Promise<string> => {
        runs += 1;
        return run(ctx);
      },
    }),
    environment: {
      storage: {
        adapter: {
          ...storage,
          get: <T>(key: string) => Bun.sleep(1).then(() => storage.get<T>(key)),
        },
        park: {
          graceMs: 5,
          autoWake: false,
        },
      },
    },
  });
  const handler = serveOpenUi(harness, {
    surface: openUiSurface({
      library: testLibrary(),
    }),
    ...THREAD,
  });
  return {
    harness,
    runs: () => runs,
    /** Send a prompt, and resolve the messages of its whole stream after the snapshot. */
    prompt: async (prompt: string): Promise<string[]> => {
      const response = await handler({
        method: 'POST',
        json: async () => ({
          prompt,
        }),
      });
      const frames = (await response.text()).split('\n\n').filter((frame) => frame !== '');
      return frames.slice(1).map((frame) => {
        const message = parseSseFrame(frame);
        assert(message);
        return message.type === 'error' ? `error: ${message.message}` : message.type;
      });
    },
  };
}

async function until(isSo: () => boolean): Promise<void> {
  while (!isSo()) {
    await Bun.sleep(0);
  }
}

const untilAborted = async (ctx: Context): Promise<string> => {
  while (!ctx.aborted) {
    await Bun.sleep(1);
  }
  return 'stopped';
};

const payOnce = (ctx: Context): Promise<string> =>
  ctx.harness.run(
    invokeTool({
      id: 'pay',
      tool: pay,
      args: {},
    }),
    {},
    ctx,
  );

describe('the stream of a prompt', () => {
  it('ends with the error its turn failed with, and that of the next prompt with its own end', async () => {
    const { prompt } = serve(async (ctx) => {
      if (says(ctx, 'bad')) {
        throw new Error('it broke');
      }
      return 'fine';
    });
    const [failure, ...rest] = await prompt('bad');
    expect(failure).toContain('it broke');
    expect(rest).toEqual([]);
    expect(await prompt('good')).toEqual([
      'done',
    ]);
    expect((await prompt('bad'))[0]).toContain('it broke');
  });

  for (const when of [
    'opens',
    'runs',
  ] as const) {
    it(`ends when its turn is aborted as it ${when}`, async () => {
      const { harness, runs, prompt } = serve(untilAborted);
      const messages = prompt('go');
      await until(() =>
        when === 'opens' ? harness.getStatus(THREAD).kind !== 'idle' : runs() > 0,
      );
      await harness.abort(THREAD);
      expect(await messages).toEqual([
        expect.stringMatching(/^error: Cancelled/),
      ]);
    });
  }

  it('does not end with the turn ahead of it', async () => {
    const { harness, runs, prompt } = serve(async (ctx) =>
      says(ctx, 'second') ? 'fine' : untilAborted(ctx),
    );
    const first = prompt('first');
    await until(() => runs() > 0);
    const second = prompt('second');
    await until(() => harness.getQueueSize(THREAD) > 0);
    await harness.abort(THREAD);
    expect((await first)[0]).toStartWith('error');
    expect(await second).toEqual([
      'done',
    ]);
  });

  it('stays open while its turn is parked, and ends once the woken turn does', async () => {
    const { harness, prompt } = serve(payOnce);
    let hasEnded = false;
    const messages = prompt('go').finally(() => {
      hasEnded = true;
    });
    await until(() => harness.getStatus(THREAD).kind !== 'idle');
    const { held } = await harness.getAgentResponse(THREAD);
    assert(held?.[0]);
    await Bun.sleep(20);
    expect(hasEnded).toBe(false);
    await harness.resolveHeld(THREAD, {
      callId: held[0].callId,
      action: 'allow',
    });
    expect(await messages).toEqual([
      'done',
    ]);
  });

  it('ends once another harness has ended its parked turn', async () => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const { harness, prompt } = serve(payOnce, storage);
    const other = serve(payOnce, storage);
    const messages = prompt('go');
    await until(() => harness.getStatus(THREAD).kind !== 'idle');
    const { held } = await harness.getAgentResponse(THREAD);
    assert(held?.[0]);
    await other.harness.resolveHeld(THREAD, {
      callId: held[0].callId,
      action: 'allow',
    });
    await other.harness.waitForIdle();
    await harness.wake();
    expect(await messages).toEqual([
      'done',
    ]);
  });
});
