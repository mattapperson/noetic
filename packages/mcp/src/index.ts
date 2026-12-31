/**
 * @noetic-tools/mcp — the MCP bridge (spec 35): `mcp()` turns any MCP server
 * into a connection, with profile negotiation (spec 36), the Tasks extension
 * (SEP-2663), the Events extension (SEP-3415) and webhook verification. The
 * only package permitted to import the MCP SDK.
 */

/** The SDK types an `auth: { kind: 'oauth', provider }` implements, so hosts need not import the MCP SDK. */
/** The shapes a server's questions and their answers take (`McpOptions.answer`). */
export type {
  CreateMessageRequestParams,
  CreateMessageResult,
  CreateMessageResultWithTools,
  DpopKeyPair,
  ElicitRequestFormParams,
  ElicitRequestURLParams,
  ElicitResult,
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  OAuthTokens,
  Root,
} from '@modelcontextprotocol/client';
/** Providers for `auth: { kind: 'oauth', provider }` that sign in with no person, and DPoP's keys. */
export {
  ClientCredentialsProvider,
  CrossAppAccessProvider,
  DpopSession,
  discoverAndRequestJwtAuthGrant,
  generateDpopKeyPair,
  PrivateKeyJwtProvider,
  requestJwtAuthorizationGrant,
  StaticPrivateKeyJwtProvider,
} from '@modelcontextprotocol/client';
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
export type {
  McpCallOptions,
  McpCompletionRef,
  McpCompletionRequest,
  McpConnectionInit,
  McpInputRequiredResult,
} from './connection';
export { McpConnection } from './connection';
export type {
  Catalog,
  Discovery,
  DiscoveryOutcome,
  OperationRoute,
  ServedParts,
} from './declaration';
export { discover, overForgivingDeterminism, overTrustedSenses } from './declaration';
export type { McpDelivery } from './errors';
export {
  connectionError,
  requestErrorPayload,
  ToolCallRefusedError,
  toolErrorPayload,
} from './errors';
export { deliveryModes } from './events';
export type { EventDelivery } from './events-wire';
export {
  EVENTS_EXTENSION,
  EVENTS_SPECIFICATION_COMMIT,
  EventsMethod,
  EventsNotification,
} from './events-wire';
export { coverageUri, parseAnomalies, parseCoverage } from './evidence';
export { createMemoryArtifactStore } from './memory-artifacts';
export { McpProvider, mcp } from './provider';
export type { McpAnswer, McpAnswerRoute, McpQuestion, McpRequestRef } from './questions';
export type { McpInputRequired, McpRequestOptions, McpResume, McpSend } from './rounds';
export type { McpServerInfo, Progress as McpProgress } from './session';
export type { WorkloadAssertionRequest, WorkloadIdentityOptions } from './sign-in';
export { WorkloadIdentityProvider } from './sign-in';
export { SpawnedTransport } from './stream-transport';
export type { McpResult, McpTasks, TaskContext, TaskSession } from './tasks';
export { createTasks, toTaskStatus } from './tasks';
export { finishSignIn, originAwareFetch } from './transports';
export type { McpUiMeta } from './ui';
export { UI_EXTENSION, UI_RESOURCE_MIME_TYPE } from './ui';
export type { McpProtocolVersion } from './versions';
export { CURRENT_PROTOCOL_VERSION, MCP_PROTOCOL_VERSIONS } from './versions';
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
  Completion as McpCompletion,
  PromptInfo as McpPrompt,
  PromptResult as McpPromptResult,
  ResourceContent as McpResourceContent,
  ResourceInfo as McpResource,
  ResourceTemplate as McpResourceTemplate,
  ToolResult as McpToolResult,
  WireInputRequest as McpInputRequest,
} from './wire';
export {
  COVERAGE_URI,
  IDENTITY_CHANGED_EVENT,
  IDENTITY_URI,
  McpMethod,
  McpNotification,
  TASKS_EXTENSION,
  UniversalTool,
} from './wire';
