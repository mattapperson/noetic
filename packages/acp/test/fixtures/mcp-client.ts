/** An agent's MCP client, connected to a tool bridge as a 2026-07-28 agent connects. */

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

export async function connectToBridge(server: {
  url: string;
  headers: ReadonlyArray<{
    name: string;
    value: string;
  }>;
}): Promise<Client> {
  const client = new Client(
    {
      name: 'test-agent',
      version: '0.0.0',
    },
    {
      versionNegotiation: {
        mode: {
          pin: '2026-07-28',
        },
      },
    },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: {
        headers: Object.fromEntries(
          server.headers.map((header) => [
            header.name,
            header.value,
          ]),
        ),
      },
    }),
  );
  return client;
}
