/**
 * @noetic-tools/mcp/server: an MCP server inside the host's own process. Its
 * tools, prompts, resources and tasks are ordinary MCP ones, and `mcp()` reaches
 * it with no subprocess and no network:
 *
 * ```ts
 * const server = inMemoryServer(() => {
 *   const mcp = new McpServer({ name: 'notes', version: '1.0.0' });
 *   mcp.registerTool('add', { inputSchema: z.object({ text: z.string() }) }, add);
 *   return mcp;
 * });
 * mcp({ name: 'notes', transport: server.transport });
 * ```
 *
 * The server classes are the MCP SDK's, exported again so a host need not
 * import it.
 */

import type { McpServer, Transport } from '@modelcontextprotocol/server';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import type { StdioServerHandle } from '@modelcontextprotocol/server/stdio';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

export type {
  CallToolResult,
  ElicitRequestFormParams,
  ServerContext,
  ToolAnnotations,
} from '@modelcontextprotocol/server';
export {
  acceptedContent,
  completable,
  inputRequired,
  inputResponse,
  McpServer,
  ResourceTemplate,
} from '@modelcontextprotocol/server';
export type { TaskHandle, TaskStore, TaskToolResult } from '@modelcontextprotocol/server/ext/tasks';
export { InMemoryTaskStore, TasksExtension } from '@modelcontextprotocol/server/ext/tasks';

//#region Types

/** @public An MCP server in this process. */
export interface InMemoryServer {
  /** Connects a client: give it to `mcp({ transport })`. Each call is a session with a server of its own. */
  readonly transport: () => Promise<Transport>;
  /** The servers of the sessions open now, to announce changes on (`sendToolListChanged()`). */
  readonly servers: ReadonlySet<McpServer>;
  /** Ends every session, and refuses new ones. */
  close(): Promise<void>;
}

//#endregion

//#region Helpers

/**
 * Makes each message its JSON, as any other transport does, so neither side
 * can change what the other holds.
 */
function serialized(transport: InMemoryTransport): InMemoryTransport {
  const send = transport.send.bind(transport);
  transport.send = (message, options) => send(JSON.parse(JSON.stringify(message)), options);
  return transport;
}

//#endregion

//#region Public API

/**
 * @public
 * Serves an MCP server to clients in the same process. `create` builds one for
 * each session, so share what the sessions share by closing over it. It speaks
 * every version `mcp()` does.
 */
export function inMemoryServer(create: () => McpServer | Promise<McpServer>): InMemoryServer {
  const servers = new Set<McpServer>();
  const sessions = new Set<StdioServerHandle>();
  let closed = false;

  const build = async (): Promise<McpServer> => {
    const server = await create();
    const { onclose } = server.server;
    server.server.onclose = () => {
      servers.delete(server);
      onclose?.();
    };
    servers.add(server);
    return server;
  };

  return {
    servers,
    async transport(): Promise<Transport> {
      if (closed) {
        throw new Error('The in-memory MCP server is closed.');
      }
      const [client, wire] = InMemoryTransport.createLinkedPair();
      const session = serveStdio(build, {
        transport: serialized(wire),
      });
      sessions.add(session);
      const { onclose } = wire;
      wire.onclose = () => {
        sessions.delete(session);
        onclose?.();
      };
      return serialized(client);
    },
    async close(): Promise<void> {
      closed = true;
      await Promise.all(
        [
          ...sessions,
        ].map((session) => session.close()),
      );
    },
  };
}

//#endregion
