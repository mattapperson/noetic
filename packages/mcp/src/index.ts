/**
 * @noetic-tools/mcp — the MCP bridge (spec 35): `mcp()` turns any MCP server
 * into a connection, with profile negotiation (spec 36), the Tasks extension
 * (SEP-2663), the Events extension (SEP-3415) and webhook verification. The
 * only package permitted to import the MCP SDK.
 */

/** The SDK types an `auth: { kind: 'oauth', provider }` implements, so hosts need not import the MCP SDK. */
export type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
export type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
export type { McpNamedValue } from '@noetic-tools/types';
export { PROFILES_CAPABILITY } from '@noetic-tools/types';
export type {
  McpAuth,
  McpConfig,
  McpFetch,
  McpHttpServer,
  McpOptions,
  McpServerTarget,
  McpStdioServer,
  McpTransportServer,
  ResolvedMcpConfig,
} from './config';
export {
  DEFAULT_MCP_TIMEOUT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  resolveMcpConfig,
} from './config';
export type { McpCallOptions, McpConnectionInit } from './connection';
export { McpConnection } from './connection';
export type {
  Catalog,
  Discovery,
  DiscoveryOutcome,
  OperationRoute,
  ServedParts,
} from './declaration';
export { discover, overForgivingDeterminism, overTrustedSenses } from './declaration';
export { connectionError, requestErrorPayload, toolErrorPayload } from './errors';
export { deliveryModes } from './events';
export { coverageUri, parseAnomalies, parseCoverage } from './evidence';
export { createMemoryArtifactStore } from './memory-artifacts';
export { McpProvider, mcp } from './provider';
export { SpawnedTransport } from './stream-transport';
export type { McpResult, McpTasks, TaskContext, TaskSession } from './tasks';
export { createTasks, toTaskStatus } from './tasks';
export { originAwareFetch } from './transports';
export type { McpUiMeta } from './ui';
export { UI_EXTENSION, UI_RESOURCE_MIME_TYPE } from './ui';
export type {
  McpWebhooks,
  SeenIds,
  WebhookDelivery,
  WebhookReceiver,
  WebhookRegistration,
  WebhookRejection,
  WebhookReply,
  WebhookVerification,
} from './webhooks';
export {
  generateWebhookSecret,
  signWebhook,
  verifyWebhook,
  WEBHOOK_TOLERANCE_SEC,
} from './webhooks';
export type {
  EventDelivery,
  ResourceContent as McpResourceContent,
  ResourceInfo as McpResource,
  ToolResult as McpToolResult,
} from './wire';
export {
  COVERAGE_URI,
  EVENTS_EXTENSION,
  IDENTITY_CHANGED_EVENT,
  IDENTITY_URI,
  McpMethod,
  McpNotification,
  TASKS_EXTENSION,
  UniversalTool,
} from './wire';
