/**
 * An MCP server built with the current SDK (`@modelcontextprotocol/server`),
 * which speaks 2026-07-28 and every version before it. The same one is served
 * in memory, over stdio and over Streamable HTTP.
 */

import { z } from 'zod';
import type { CallToolResult, TaskHandle } from '../src/server';
import {
  acceptedContent,
  completable,
  InMemoryTaskStore,
  inputRequired,
  McpServer,
  ResourceTemplate,
  TasksExtension,
} from '../src/server';

//#region Helpers

/** A 1×1 PNG. */
export const PIXEL =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function text(value: string): CallToolResult {
  return {
    content: [
      {
        type: 'text',
        text: value,
      },
    ],
  };
}

/** Asks who a report is for, and finishes with the answer. */
async function reportFor(handle: TaskHandle): Promise<void> {
  const answers = await handle.requireInput({
    who: {
      method: 'elicitation/create',
      params: {
        mode: 'form',
        message: 'Who is it for?',
        requestedSchema: {
          type: 'object',
          properties: {
            name: {
              type: 'string',
            },
          },
        },
      },
    },
  });
  await handle.complete(text(JSON.stringify(answers.who)));
}

const NameSchema = z.object({
  name: z.string(),
});

const CITIES = [
  'Berlin',
  'Bern',
  'Paris',
];

//#endregion

//#region Server

/** What the sessions of one test server share. */
export interface CurrentState {
  /** How often each tool ran, rounds included. */
  readonly runs: Record<string, number>;
  readonly tasks: InMemoryTaskStore;
  /** Tools added after the server started. */
  readonly extra: Set<string>;
  note: string;
}

export function currentState(): CurrentState {
  return {
    runs: {},
    tasks: new InMemoryTaskStore(),
    extra: new Set(),
    note: 'first',
  };
}

export function currentServer(state: CurrentState): McpServer {
  const tasks = new TasksExtension(state.tasks, {
    defaultPollIntervalMs: 10,
  });
  const server = new McpServer(
    {
      name: 'current',
      version: '2.0.0',
    },
    {
      instructions: 'Be kind.',
      capabilities: {
        logging: {},
        resources: {
          subscribe: true,
          listChanged: true,
        },
      },
      extensions: [
        tasks,
      ],
    },
  );
  const ran = (name: string): number => {
    state.runs[name] = (state.runs[name] ?? 0) + 1;
    return state.runs[name];
  };

  server.registerTool(
    'echo',
    {
      inputSchema: z.object({
        text: z.string(),
      }),
    },
    async ({ text: said }) => {
      ran('echo');
      return text(said);
    },
  );
  server.registerTool(
    'sum',
    {
      inputSchema: z.object({
        a: z.number(),
        b: z.number(),
      }),
      outputSchema: z.object({
        total: z.number(),
      }),
    },
    async ({ a, b }) => ({
      content: [],
      structuredContent: {
        total: a + b,
      },
    }),
  );
  server.registerTool('picture', {}, async () => ({
    content: [
      {
        type: 'image',
        data: PIXEL,
        mimeType: 'image/png',
      },
    ],
  }));
  server.registerTool('ask', {}, async (ctx) => {
    const run = ran('ask');
    const answer = acceptedContent(ctx.mcpReq.inputResponses, 'who', NameSchema);
    if (answer === undefined) {
      return inputRequired({
        inputRequests: {
          who: inputRequired.elicit({
            message: 'Who are you?',
            requestedSchema: NameSchema,
          }),
        },
        requestState: 'state-1',
      });
    }
    return text(`Hello ${answer.name} (run ${run}, ${ctx.mcpReq.requestState()})`);
  });
  server.registerTool('plan', {}, async (ctx) => {
    const reply = ctx.mcpReq.inputResponses?.reply;
    if (reply === undefined) {
      return inputRequired({
        inputRequests: {
          reply: inputRequired.createMessage({
            maxTokens: 10,
            messages: [
              {
                role: 'user',
                content: {
                  type: 'text',
                  text: 'What is the weather?',
                },
              },
            ],
            tools: [
              {
                name: 'weather',
                inputSchema: {
                  type: 'object',
                },
              },
            ],
          }),
        },
      });
    }
    return text(JSON.stringify(reply));
  });
  server.registerTool('progress', {}, async (ctx) => {
    const token = ctx.mcpReq._meta?.progressToken;
    if (token !== undefined) {
      for (const progress of [
        1,
        2,
      ]) {
        await ctx.mcpReq.notify({
          method: 'notifications/progress',
          params: {
            progressToken: token,
            progress,
            total: 2,
          },
        });
      }
    }
    return text('done');
  });
  server.registerTool('log', {}, async (ctx) => {
    await ctx.mcpReq.log('info', 'a line');
    return text('logged');
  });
  server.registerTool('hang', {}, async (ctx) => {
    ran('hang');
    await new Promise<void>((resolve) => {
      ctx.mcpReq.signal.addEventListener('abort', () => resolve());
    });
    ran('hang aborted');
    return text('stopped');
  });
  server.registerTool('report', {}, async (ctx) => {
    const task = await tasks.create(ctx);
    const handle = state.tasks.handle(task.taskId);
    void reportFor(handle).catch(() => {});
    return task;
  });
  for (const name of state.extra) {
    server.registerTool(name, {}, async () => text(name));
  }
  server.registerPrompt(
    'greet',
    {
      description: 'Greets somebody in a city',
      argsSchema: z.object({
        city: completable(z.string(), (value) => CITIES.filter((city) => city.startsWith(value))),
      }),
    },
    async ({ city }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Hello from ${city}`,
          },
        },
      ],
    }),
  );
  server.registerResource('note', 'note://main', {}, async (uri) => ({
    contents: [
      {
        uri: uri.href,
        text: state.note,
      },
    ],
  }));
  server.registerResource(
    'city',
    new ResourceTemplate('city://{name}', {
      list: undefined,
      complete: {
        name: (value) => CITIES.filter((city) => city.startsWith(value)),
      },
    }),
    {},
    async (uri, { name }) => ({
      contents: [
        {
          uri: uri.href,
          text: `City of ${String(name)}`,
        },
      ],
    }),
  );
  return server;
}

//#endregion
