import { describe, expect, it } from 'bun:test';
import { checkConformance } from '../src/conformance';
import type { TaskContext } from '../src/index';
import { createMemoryArtifactStore, createTasks, mcp, PROFILES_CAPABILITY } from '../src/index';

describe('@noetic-tools/mcp entry points', () => {
  it('exports mcp(), createTasks(), the profiles capability key, and the conformance runner', () => {
    expect(PROFILES_CAPABILITY).toBe('tools.noetic/profiles');
    expect(typeof mcp).toBe('function');
    expect(typeof createTasks).toBe('function');
    expect(typeof checkConformance).toBe('function');
  });

  it('constructs a task client via exported createTasks and TaskContext', async () => {
    const ctx: TaskContext = {
      session: {
        async request(_method, _params, schema) {
          return schema.parse({
            taskId: 't1',
            status: 'completed',
            result: {
              structuredContent: {
                ok: true,
              },
            },
          });
        },
        on() {
          return () => {};
        },
      },
      artifacts: createMemoryArtifactStore(),
      meta: {},
      pollIntervalMs: 10,
    };
    const tasks = createTasks(ctx);
    expect(
      await tasks.result('t1', {
        signal: new AbortController().signal,
      }),
    ).toEqual({
      status: 'ok',
      output: {
        ok: true,
      },
    });
  });
});
