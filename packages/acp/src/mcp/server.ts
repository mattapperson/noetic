/**
 * The MCP server an ACP agent connects to for its Noetic tools.
 *
 * It only translates: `tools/list` reads the host's listing and `tools/call`
 * forwards to `host.call`, which runs the same pipeline a model's tool call
 * does. Nothing here knows how a Noetic tool executes.
 */

import type { CallToolRequest, CallToolResult, Tool } from '@modelcontextprotocol/server';
import { Server } from '@modelcontextprotocol/server';
import type { AcpTool, AcpToolCall, AcpToolHost } from '@noetic-tools/types';

//#region Agent hints

/**
 * Claude Code reads these per-tool `_meta` keys. Without them it hides MCP
 * tools behind a ToolSearch step and saves large results to a file, so the
 * model would neither see the tools up front nor read their full output.
 */
const ALWAYS_LOAD = 'anthropic/alwaysLoad';
const MAX_RESULT_SIZE_CHARS = 'anthropic/maxResultSizeChars';
const UNBOUNDED_RESULT_CHARS = 1e9;

/**
 * Keys under which agents put their own id for a call in the request `_meta`.
 * Each equals the `toolCallId` of the agent's ACP `tool_call` for that call.
 */
const AGENT_CALL_ID_KEYS = [
  'claudecode/toolUseId',
  'callId',
] as const;

//#endregion

//#region Helpers

function toMcpTool(tool: AcpTool): Tool {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: {
      type: 'object',
      ...tool.inputSchema,
    },
    ...(tool.title !== undefined
      ? {
          title: tool.title,
        }
      : {}),
    _meta: {
      [ALWAYS_LOAD]: true,
      [MAX_RESULT_SIZE_CHARS]: UNBOUNDED_RESULT_CHARS,
    },
  };
}

/** The agent's id for a call, read from the MCP request `_meta`. */
export function agentCallIdOf(meta: Record<string, unknown> | undefined): string | undefined {
  if (!meta) {
    return undefined;
  }
  for (const key of AGENT_CALL_ID_KEYS) {
    const value = meta[key];
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

function textResult(output: string, isError: boolean): CallToolResult {
  return {
    content: [
      {
        type: 'text',
        text: output,
      },
    ],
    isError,
  };
}

//#endregion

//#region Calls

/** Run one `tools/call` on the tool host. */
async function runToolCall(
  host: AcpToolHost | undefined,
  params: CallToolRequest['params'],
  call: Pick<AcpToolCall, 'signal' | 'redelivered'>,
): Promise<CallToolResult> {
  if (!host) {
    return textResult(`Error: unknown tool '${params.name}'`, true);
  }
  const result = await host.call({
    name: params.name,
    args: params.arguments ?? {},
    agentCallId: agentCallIdOf(params._meta),
    ...call,
  });
  return textResult(result.output, result.isError);
}

//#endregion

//#region Public API

/**
 * Build the MCP server that answers one request from the tool host `getHost`
 * gives then. `redelivered` marks a request an earlier host was already given.
 */
export function createToolServer(
  getHost: () => AcpToolHost | undefined,
  { redelivered }: Pick<AcpToolCall, 'redelivered'> = {},
): Server {
  const server = new Server(
    {
      name: 'noetic',
      version: '1.0.0',
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  server.setRequestHandler('tools/list', async () => ({
    tools: (getHost()?.tools ?? []).map(toMcpTool),
  }));

  server.setRequestHandler('tools/call', (request, ctx) =>
    runToolCall(getHost(), request.params, {
      signal: ctx.mcpReq.signal,
      redelivered,
    }),
  );

  return server;
}

//#endregion
