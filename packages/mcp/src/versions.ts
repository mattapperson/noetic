/**
 * The protocol versions `mcp()` speaks. 2026-07-28 has no handshake and no
 * session: every request names its version, and a server that needs input
 * answers `input_required`. Every version before it opens with `initialize`
 * and may send requests of its own while a call is open.
 */

//#region Constants

/** @public The first version with no handshake. */
export const CURRENT_PROTOCOL_VERSION = '2026-07-28';

/** @public Every version `mcp()` speaks, newest first. */
export const MCP_PROTOCOL_VERSIONS = [
  CURRENT_PROTOCOL_VERSION,
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const;

/** @public A version `mcp()` speaks. */
export type McpProtocolVersion = (typeof MCP_PROTOCOL_VERSIONS)[number];

//#endregion

//#region Public API

/** The versions of `offered` (default every one), newest first, that open with `initialize`. */
export function handshakeVersions(
  offered: ReadonlyArray<McpProtocolVersion> = MCP_PROTOCOL_VERSIONS,
): McpProtocolVersion[] {
  return MCP_PROTOCOL_VERSIONS.filter(
    (version) => version !== CURRENT_PROTOCOL_VERSION && offered.includes(version),
  );
}

//#endregion
