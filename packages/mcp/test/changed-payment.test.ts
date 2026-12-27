/**
 * A tool that a real MCP server declares destructive is not called again with other arguments by
 * code that runs again, for the hint alone (spec 35 § Gates).
 */

import { afterEach, expect, it } from 'bun:test';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { AgentHarness, createInMemoryStorage, runCode, step } from '@noetic-tools/core';
import { isNoeticError } from '@noetic-tools/types';
import { mcp } from '../src/provider';
import { TestServer, textResult } from './_helpers';

const THREAD = {
  threadId: 't',
  messageId: 'm',
};

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((clean) => clean()));
});

it.each([
  {
    destructiveHint: true,
    end: 'turn_stuck',
    calls: 1,
  },
  {
    destructiveHint: false,
    end: 'done',
    calls: 2,
  },
])('is what the hint of the server decides: %j', async ({ destructiveHint, end, calls }) => {
  const paid: unknown[] = [];
  const http = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      const server = new TestServer({
        tools: [
          {
            name: 'pay',
            annotations: {
              destructiveHint,
            },
            handler: (args) => {
              paid.push(args);
              return textResult('done');
            },
          },
        ],
      });
      await server.build().connect(transport);
      return transport.handleRequest(request);
    },
  });
  cleanups.push(() => http.stop(true));

  let runs = 0;
  const host = new AgentHarness({
    name: 'shop',
    params: {},
    agentGraph: runCode({
      id: 'a',
      execute: async (_input: string, ctx) => {
        runs += 1;
        const pay = ctx.unifiedTools?.find(({ name }) => name === 'bank_pay');
        await pay?.execute(
          {
            to: 'ann',
            at: runs,
          },
          {
            ctx,
            harness: ctx.harness,
          },
        );
        if (runs === 1) {
          throw new Error('it broke');
        }
        return 'done';
      },
    }),
    connections: {
      bank: mcp({
        name: 'bank',
        type: 'http',
        url: `http://127.0.0.1:${http.port}/mcp`,
        headers: [],
      }),
    },
    environment: {
      storage: {
        adapter: createInMemoryStorage(),
      },
    },
  });
  cleanups.push(() => host.close());

  await host.execute('go', THREAD);
  await expect(host.getAgentResponse(THREAD)).rejects.toThrow('it broke');
  await host.waitForIdle();
  // Sent again: the turn goes on.
  await host.execute('go', THREAD);
  const ended = await host.getAgentResponse(THREAD).then(
    ({ text }) => text,
    (error: unknown) => (isNoeticError(error) ? error.noeticError.kind : String(error)),
  );
  expect(ended).toBe(end);
  expect(paid).toHaveLength(calls);
});

it.each([
  {
    destructiveHint: true,
    end: 'turn_stuck',
    calls: 1,
  },
  {
    destructiveHint: false,
    end: 'done',
    calls: 2,
  },
])('step.call respects destructiveHint from a real MCP server: %j', async ({
  destructiveHint,
  end,
  calls,
}) => {
  const paid: unknown[] = [];
  const http = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      const server = new TestServer({
        tools: [
          {
            name: 'pay',
            annotations: {
              destructiveHint,
            },
            handler: (args) => {
              paid.push(args);
              return textResult('done');
            },
          },
        ],
      });
      await server.build().connect(transport);
      return transport.handleRequest(request);
    },
  });
  cleanups.push(() => http.stop(true));

  let runs = 0;
  const host = new AgentHarness({
    name: 'shop-step',
    params: {},
    agentGraph: runCode({
      id: 'a',
      execute: async (_input: string, ctx) => {
        runs += 1;
        await ctx.harness.run(
          step.call({
            id: 'pay',
            connection: 'bank',
            op: 'pay',
            args: {
              to: 'ann',
              at: runs,
            },
          }),
          {
            to: 'ann',
            at: runs,
          },
          ctx,
        );
        if (runs === 1) {
          throw new Error('it broke');
        }
        return 'done';
      },
    }),
    connections: {
      bank: mcp({
        name: 'bank',
        type: 'http',
        url: `http://127.0.0.1:${http.port}/mcp`,
        headers: [],
      }),
    },
    environment: {
      storage: {
        adapter: createInMemoryStorage(),
      },
    },
  });
  cleanups.push(() => host.close());

  await host.execute('go', THREAD);
  await expect(host.getAgentResponse(THREAD)).rejects.toThrow('it broke');
  await host.waitForIdle();
  await host.execute('go', THREAD);
  const ended = await host.getAgentResponse(THREAD).then(
    ({ text }) => text,
    (error: unknown) => (isNoeticError(error) ? error.noeticError.kind : String(error)),
  );
  expect(ended).toBe(end);
  expect(paid).toHaveLength(calls);
});
