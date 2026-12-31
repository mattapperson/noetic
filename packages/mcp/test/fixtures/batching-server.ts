/**
 * A 2025-03-26 server that answers in batches, as no SDK release does: over
 * stdio as a process of its own, or over HTTP from `serveBatches`.
 */

interface Message {
  readonly id?: number | string;
  readonly method?: string;
}

const RESULTS: Readonly<Record<string, object>> = {
  initialize: {
    protocolVersion: '2025-03-26',
    serverInfo: {
      name: 'batching',
      version: '1.0.0',
    },
    capabilities: {
      tools: {},
      logging: {},
    },
  },
  'tools/list': {
    tools: [
      {
        name: 'echo',
        inputSchema: {
          type: 'object',
        },
      },
    ],
  },
  'tools/call': {
    content: [
      {
        type: 'text',
        text: 'a [batched]\n\nanswer: ü',
      },
    ],
  },
};

/** The batch a request is answered with: a log line, and the result. */
function answer({ id, method = '' }: Message): object[] | undefined {
  if (id === undefined) {
    return undefined;
  }
  return [
    {
      jsonrpc: '2.0',
      method: 'notifications/message',
      params: {
        level: 'info',
        data: method,
      },
    },
    {
      jsonrpc: '2.0',
      id,
      ...(RESULTS[method] === undefined
        ? {
            error: {
              code: -32601,
              message: 'Method not found',
            },
          }
        : {
            result: RESULTS[method],
          }),
    },
  ];
}

export function serveBatches(): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    port: 0,
    fetch: async (request) => {
      if (request.method !== 'POST') {
        return new Response(null, {
          status: 405,
        });
      }
      const batch = answer(await request.json());
      return batch === undefined
        ? new Response(null, {
            status: 202,
          })
        : new Response(`event: message\nid: 7\ndata: ${JSON.stringify(batch)}\n\n`, {
            headers: {
              'content-type': 'text/event-stream',
            },
          });
    },
  });
}

if (import.meta.main) {
  for await (const line of console) {
    if (line === '') {
      continue;
    }
    const batch = answer(JSON.parse(line));
    if (batch !== undefined) {
      console.log(JSON.stringify(batch));
    }
  }
}
