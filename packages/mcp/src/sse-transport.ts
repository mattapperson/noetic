/** The deprecated HTTP+SSE client transport (MCP 2024-11-05). */

import type { OAuthClientProvider, Transport } from '@modelcontextprotocol/client';
import { SSEClientTransport } from '@modelcontextprotocol/client';
import type { McpFetch } from './config';

/** @public What both HTTP transports are built with. */
export interface HttpTransportOptions {
  readonly fetch: McpFetch;
  readonly requestInit?: {
    readonly headers: Record<string, string>;
  };
  readonly authProvider?: OAuthClientProvider;
}

/** Whether a session runs over HTTP+SSE, whose session id the SDK keeps to itself. */
export function isSseTransport(transport: Transport): boolean {
  return transport instanceof SSEClientTransport;
}

/** @public Builds an HTTP+SSE client transport for a remote MCP endpoint. */
export function createSseTransport(url: URL, options: HttpTransportOptions): SSEClientTransport {
  return new SSEClientTransport(url, options);
}
