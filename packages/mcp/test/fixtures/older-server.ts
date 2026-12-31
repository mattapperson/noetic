/**
 * Child-process fixture: a server built with an older release of the MCP SDK,
 * the newest one that spoke a given protocol version. `argv`: the package the
 * release is installed as, and `stdio`, `http` or `sse`. The HTTP ones print
 * their port on stdout.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

const [release = '@modelcontextprotocol/sdk', wire = 'stdio'] = process.argv.slice(2);

// Every release has these modules; the types are the newest one's.
const { Server }: typeof import('@modelcontextprotocol/sdk/server/index.js') = await import(
  `${release}/server/index.js`
);
const types: typeof import('@modelcontextprotocol/sdk/types.js') = await import(
  `${release}/types.js`
);

type OldServer = InstanceType<typeof Server>;

const runs: Record<string, number> = {};
let rootChanges = 0;

const TOOLS = [
  'echo',
  'ask',
  'visit',
  'think',
  'folders',
  'hang',
  'progress',
  'grow',
  'touch',
  'plan',
];
const grown: string[] = [];

function text(value: string) {
  return {
    content: [
      {
        type: 'text' as const,
        text: value,
      },
    ],
  };
}

function build(): OldServer {
  const server = new Server(
    {
      name: 'older',
      version: '1.0.0',
    },
    {
      capabilities: {
        tools: {
          listChanged: true,
        },
        resources: {
          subscribe: true,
        },
        prompts: {},
        logging: {},
      },
    },
  );
  server.setRequestHandler(types.ListToolsRequestSchema, async () => ({
    tools: [
      ...TOOLS,
      ...grown,
    ].map((name) => ({
      name,
      inputSchema: {
        type: 'object' as const,
      },
    })),
  }));
  server.setRequestHandler(types.CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args, _meta } = request.params;
    runs[name] = (runs[name] ?? 0) + 1;
    const run = runs[name];
    // The first releases have no `extra.sendRequest`, and one stream for everything.
    const ask: typeof extra.sendRequest = extra.sendRequest ?? server.request.bind(server);
    const tell: typeof extra.sendNotification =
      extra.sendNotification ?? server.notification.bind(server);
    const tools: Record<string, () => Promise<ReturnType<typeof text>>> = {
      echo: async () => text(String(args?.text)),
      ask: async () => {
        const answer = await ask(
          {
            method: 'elicitation/create',
            params: {
              message: 'Who are you?',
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
          types.ElicitResultSchema,
        );
        return text(`${answer.action} ${String(answer.content?.name)} (run ${run})`);
      },
      visit: async () => {
        const answer = await ask(
          {
            method: 'elicitation/create',
            params: {
              mode: 'url',
              message: 'Sign in here',
              url: 'https://example.com/sign-in',
              elicitationId: 'e1',
            },
          },
          types.ElicitResultSchema,
        );
        return text(answer.action);
      },
      think: async () => {
        const answer = await ask(
          {
            method: 'sampling/createMessage',
            params: {
              maxTokens: 10,
              messages: [
                {
                  role: 'user',
                  content: {
                    type: 'text',
                    text: 'Say hi',
                  },
                },
              ],
            },
          },
          types.CreateMessageResultSchema,
        );
        return text(JSON.stringify(answer.content));
      },
      plan: async () => {
        const answer = await ask(
          {
            method: 'sampling/createMessage',
            params: {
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
            },
          },
          types.CreateMessageResultWithToolsSchema,
        );
        return text(JSON.stringify(answer.content));
      },
      folders: async () => {
        const answer = await ask(
          {
            method: 'roots/list',
          },
          types.ListRootsResultSchema,
        );
        return text(`${answer.roots.map((root) => root.uri).join(',')} (${rootChanges} changes)`);
      },
      hang: () => new Promise(() => {}),
      progress: async () => {
        const progressToken = _meta?.progressToken;
        if (progressToken !== undefined) {
          await tell({
            method: 'notifications/progress',
            params: {
              progressToken,
              progress: 1,
              total: 1,
            },
          });
        }
        return text('done');
      },
      grow: async () => {
        grown.push(`grown-${run}`);
        await tell({
          method: 'notifications/tools/list_changed',
        });
        return text('grown');
      },
      touch: async () => {
        await tell({
          method: 'notifications/resources/updated',
          params: {
            uri: 'note://main',
          },
        });
        return text('touched');
      },
    };
    return (tools[name] ?? (async () => text(name)))();
  });
  server.setNotificationHandler(types.RootsListChangedNotificationSchema, () => {
    rootChanges += 1;
  });
  server.setRequestHandler(types.ListPromptsRequestSchema, async () => ({
    prompts: [
      {
        name: 'greet',
        arguments: [
          {
            name: 'city',
          },
        ],
      },
    ],
  }));
  server.setRequestHandler(types.GetPromptRequestSchema, async (request) => ({
    messages: [
      {
        role: 'user' as const,
        content: {
          type: 'text' as const,
          text: `Hello from ${request.params.arguments?.city}`,
        },
      },
    ],
  }));
  server.setRequestHandler(types.ListResourcesRequestSchema, async () => ({
    resources: [
      {
        uri: 'note://main',
        name: 'note',
      },
    ],
  }));
  server.setRequestHandler(types.ListResourceTemplatesRequestSchema, async () => ({
    resourceTemplates: [
      {
        uriTemplate: 'city://{name}',
        name: 'city',
      },
    ],
  }));
  server.setRequestHandler(types.ReadResourceRequestSchema, async (request) => ({
    contents: [
      {
        uri: request.params.uri,
        text: `read ${request.params.uri}`,
      },
    ],
  }));
  server.setRequestHandler(types.SubscribeRequestSchema, async () => ({}));
  server.setRequestHandler(types.UnsubscribeRequestSchema, async () => ({}));
  return server;
}

type Route = (request: IncomingMessage, response: ServerResponse) => Promise<void>;

async function httpRoute(): Promise<Route> {
  const {
    StreamableHTTPServerTransport,
  }: typeof import('@modelcontextprotocol/sdk/server/streamableHttp.js') = await import(
    `${release}/server/streamableHttp.js`
  );
  const sessions = new Map<string, InstanceType<typeof StreamableHTTPServerTransport>>();
  return async (request, response) => {
    const known = sessions.get(String(request.headers['mcp-session-id']));
    if (known !== undefined) {
      await known.handleRequest(request, response);
      return;
    }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, transport);
      },
    });
    await build().connect(transport);
    await transport.handleRequest(request, response);
  };
}

async function sseRoute(): Promise<Route> {
  const { SSEServerTransport }: typeof import('@modelcontextprotocol/sdk/server/sse.js') =
    await import(`${release}/server/sse.js`);
  const sessions = new Map<string, InstanceType<typeof SSEServerTransport>>();
  return async (request, response) => {
    if (request.method === 'GET') {
      const transport = new SSEServerTransport('/messages', response);
      sessions.set(transport.sessionId, transport);
      await build().connect(transport);
      return;
    }
    const id = new URL(request.url ?? '', 'http://localhost').searchParams.get('sessionId');
    await sessions.get(id ?? '')?.handlePostMessage(request, response);
  };
}

if (wire === 'stdio') {
  const { StdioServerTransport }: typeof import('@modelcontextprotocol/sdk/server/stdio.js') =
    await import(`${release}/server/stdio.js`);
  await build().connect(new StdioServerTransport());
} else {
  const route = await (wire === 'sse' ? sseRoute() : httpRoute());
  const http = createServer((request, response) => void route(request, response));
  http.listen(0, '127.0.0.1', () => {
    const { port }: AddressInfo = Object.assign(
      {
        port: 0,
        address: '',
        family: '',
      },
      http.address(),
    );
    console.log(port);
  });
}
