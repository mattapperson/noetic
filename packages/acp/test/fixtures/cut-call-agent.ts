/**
 * Child-process fixture: an ACP agent that, on each prompt, calls the `act` tool
 * on the `noetic` MCP server once, under its own id for the call as Claude Code
 * and Codex do, and answers with the call's result, or why it failed.
 */

import { appendFileSync } from 'node:fs';
import { Readable, Writable } from 'node:stream';
import type * as acp from '@agentclientprotocol/sdk';
import { AgentSideConnection, ndJsonStream } from '@agentclientprotocol/sdk';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { frameworkCast } from '@noetic-tools/types';

if (process.env.CUT_CALL_AGENT_PIDS) {
  appendFileSync(process.env.CUT_CALL_AGENT_PIDS, `${process.pid}\n`);
}

async function callAct(server: acp.McpServer | undefined): Promise<string> {
  if (!server || !('type' in server) || server.type !== 'http') {
    return 'no http server';
  }
  const client = new Client({
    name: 'cut-call-agent',
    version: '0.0.0',
  });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: {
        headers: Object.fromEntries(
          server.headers.map((h) => [
            h.name,
            h.value,
          ]),
        ),
      },
    }),
  );
  const result = await client.callTool(
    {
      name: 'act',
      arguments: {},
      _meta: {
        callId: 'call-1',
      },
    },
    {
      timeout: 6e4,
    },
  );
  const parts = frameworkCast<
    Array<{
      text?: string;
    }>
  >(result.content);
  return `${result.isError ? 'refused' : 'done'}: ${parts.map((p) => p.text ?? '').join('')}`;
}

new AgentSideConnection(
  (conn) => {
    let servers: acp.McpServer[] = [];
    return {
      async initialize() {
        return {
          protocolVersion: 1,
          agentCapabilities: {
            mcpCapabilities: {
              http: true,
            },
          },
        };
      },
      async newSession(params) {
        servers = params.mcpServers;
        return {
          sessionId: 'cut-call-1',
        };
      },
      async authenticate() {},
      async cancel() {},
      async prompt(params) {
        const text = await callAct(servers.find((s) => s.name === 'noetic')).catch(
          (e: unknown) => `transport failed: ${String(e)}`,
        );
        await conn.sessionUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text,
            },
          },
        });
        return {
          stopReason: 'end_turn',
        };
      },
    };
  },
  ndJsonStream(
    frameworkCast<WritableStream<Uint8Array>>(Writable.toWeb(process.stdout)),
    frameworkCast<ReadableStream<Uint8Array>>(Readable.toWeb(process.stdin)),
  ),
);
