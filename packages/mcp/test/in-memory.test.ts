/** `inMemoryServer()`: an ordinary MCP server inside the host's process. */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import { inMemoryServer } from '../src/server';
import { currentServer, currentState, PIXEL } from './_current';
import { said, waitFor } from './_helpers';
import { cleanup, connectTo, onCleanup } from './_real';

afterEach(cleanup);

const { signal } = new AbortController();

const options = {
  signal,
  idempotencyKey: 'k',
};

function serve() {
  const state = currentState();
  const server = inMemoryServer(() => currentServer(state));
  onCleanup(() => server.close());
  return {
    state,
    server,
    target: {
      transport: server.transport,
    },
  };
}

describe('inMemoryServer', () => {
  it('answers with structured results and images', async () => {
    const { target } = serve();
    const connection = await connectTo(target);
    expect(
      await connection.call(
        'sum',
        {
          a: 2,
          b: 3,
        },
        options,
      ),
    ).toEqual({
      status: 'ok',
      output: {
        total: 5,
      },
    });
    const picture = await connection.call(
      'picture',
      {},
      {
        ...options,
        includeRaw: true,
      },
    );
    assert(picture.status === 'ok');
    expect(picture.raw?.content).toEqual([
      {
        type: 'image',
        data: PIXEL,
        mimeType: 'image/png',
      },
    ]);
  });

  it('shares state between sessions, and nothing else', async () => {
    const { target, server, state } = serve();
    const first = await connectTo(target);
    await connectTo(target);
    expect(server.servers.size).toBe(2);
    await first.call(
      'echo',
      {
        text: 'hi',
      },
      options,
    );
    expect(state.runs.echo).toBe(1);
    await first.release();
    await waitFor(() => server.servers.size === 1);
  });

  it('runs a task, and cancels one', async () => {
    const { target, state } = serve();
    const connection = await connectTo(target);
    const started = await connection.call('report', {}, options);
    assert(started.status === 'task');
    // Nobody can answer a form here, so the server may not ask for one.
    await connection.tasks.cancel(started.taskId);
    expect(
      await connection.tasks.result(started.taskId, {
        signal,
      }),
    ).toMatchObject({
      status: 'error',
      error: {
        code: 'cancelled',
      },
    });
    expect((await state.tasks.get(started.taskId))?.status).toBe('cancelled');
  });

  it('shows a task that waits, and takes an answer from elsewhere', async () => {
    const { target } = serve();
    const connection = await connectTo(target, {
      answer: {
        // Never answers: the answer below arrives first.
        form: () => new Promise(() => {}),
      },
    });
    const started = await connection.call('report', {}, options);
    assert(started.status === 'task');
    await connection.tasks.respond(started.taskId, 'who', {
      name: 'Grace',
    });
    expect(
      await connection.tasks.result(started.taskId, {
        signal,
      }),
    ).toMatchObject(
      said(
        JSON.stringify({
          action: 'accept',
          content: {
            name: 'Grace',
          },
        }),
      ),
    );
  });

  it('tells a tool that its call was cancelled', async () => {
    const { target, state } = serve();
    const connection = await connectTo(target);
    const cancelled = new AbortController();
    const call = connection.call(
      'hang',
      {},
      {
        ...options,
        signal: cancelled.signal,
      },
    );
    await waitFor(() => state.runs.hang === 1);
    cancelled.abort(new Error('stop'));
    await expect(call).rejects.toThrow('stop');
    await waitFor(() => state.runs['hang aborted'] === 1);
  });

  it('announces a new tool and a changed resource', async () => {
    const { target, server } = serve();
    const connection = await connectTo(target);
    let changes = 0;
    let updates = 0;
    connection.onChange(() => {
      changes += 1;
    });
    const stop = await connection.subscribeResource(
      'note://main',
      () => {
        updates += 1;
      },
      {
        signal,
      },
    );
    const [mcpServer] = server.servers;
    assert(mcpServer !== undefined);
    mcpServer.registerTool('late', {}, async () => ({
      content: [],
    }));
    await waitFor(() => 'late' in connection.manifest.operations);
    expect(changes).toBeGreaterThan(0);

    await waitFor(() => {
      void mcpServer.server.sendResourceUpdated({
        uri: 'note://main',
      });
      return updates > 0;
    });
    await stop();
  });

  it('ends its sessions when closed, and takes no more', async () => {
    const { target, server } = serve();
    const connection = await connectTo(target);
    await server.close();
    await connection.closed;
    expect(connection.unavailable).toBeDefined();
    await expect(connectTo(target)).rejects.toThrow('closed');
  });
});
