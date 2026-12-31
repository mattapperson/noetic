/**
 * The wire vocabulary `mcp()` speaks: core MCP methods and notifications, the
 * Tasks extension (SEP-2663), the universal Noetic parts every profiled server
 * provides (spec 36 § Parts every server provides), and permissive zod schemas
 * for every result the bridge reads. The Events extension is in
 * `events-wire.ts`.
 *
 * Tasks (SEP-2663): a `tools/call` may answer with a task instead of a
 * result: `{ resultType: 'task', taskId, status, … }`, or
 * `{ task: { taskId, … } }` from a 2025-11-25 server. `tasks/get { taskId }`
 * reports `status` (`working` · `input_required` · `completed` · `failed` ·
 * `cancelled`), `inputRequests` while input is required, and the final `result`
 * (a `CallToolResult`) once completed; a 2025-11-25 server answers that by
 * `tasks/result`. `tasks/update { taskId, inputResponses }` answers input
 * requests and `tasks/cancel { taskId }` cancels.
 */

import { z } from 'zod';
import { ResourceMetaSchema, ToolMetaSchema } from './ui';

//#region Capability keys and names

/** @public The MCP `extensions` capability key of the Tasks extension (SEP-2663). */
export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';

/** @public The resource every profiled server serves its OVP subject at. */
export const IDENTITY_URI = 'noetic://identity';

/** @public The optional resource listing OVP blind spots since a cursor. */
export const COVERAGE_URI = 'noetic://coverage';

/** @public The event a profiled server sends when its identity changes. */
export const IDENTITY_CHANGED_EVENT = 'identity.changed';

/** @public The universal tools of spec 36 § Parts every server provides. */
export const UniversalTool = {
  Reset: 'noetic.reset',
  Provision: 'noetic.provision',
  Release: 'noetic.release',
  Detect: 'noetic.detect',
} as const;

/** @public One of `UniversalTool`. */
export type UniversalTool = (typeof UniversalTool)[keyof typeof UniversalTool];

/** @public The request methods the bridge sends. */
export const McpMethod = {
  ToolsCall: 'tools/call',
  ToolsList: 'tools/list',
  ResourcesList: 'resources/list',
  ResourcesRead: 'resources/read',
  ResourcesSubscribe: 'resources/subscribe',
  ResourcesUnsubscribe: 'resources/unsubscribe',
  ResourceTemplatesList: 'resources/templates/list',
  PromptsList: 'prompts/list',
  PromptsGet: 'prompts/get',
  Complete: 'completion/complete',
  SetLogLevel: 'logging/setLevel',
  TasksGet: 'tasks/get',
  TasksResult: 'tasks/result',
  TasksUpdate: 'tasks/update',
  TasksCancel: 'tasks/cancel',
} as const;

/** @public The notifications the bridge listens for. */
export const McpNotification = {
  ToolsListChanged: 'notifications/tools/list_changed',
  ResourcesListChanged: 'notifications/resources/list_changed',
  ResourceUpdated: 'notifications/resources/updated',
  PromptsListChanged: 'notifications/prompts/list_changed',
  /** A log line, sent when `McpOptions.logLevel` asks for them. */
  Message: 'notifications/message',
  /** A 2025-11-25 server saying the page behind a link it asked for is done. */
  ElicitationComplete: 'notifications/elicitation/complete',
  TaskStatus: 'notifications/tasks/status',
  /** A 2026-07-28 server saying what became of a task, on a stream that asked for it. */
  TaskChanged: 'notifications/tasks',
  /** Sent, not heard: the folders of `McpAnswer.roots` are others now. */
  RootsListChanged: 'notifications/roots/list_changed',
} as const;

//#endregion

//#region Result schemas

/** @public One MCP content block, loosely. */
export const ContentBlockSchema = z.looseObject({
  type: z.string(),
});

/** @public A `CallToolResult`, loosely. */
export const ToolResultSchema = z.looseObject({
  content: z.array(ContentBlockSchema).optional(),
  structuredContent: z.unknown().optional(),
  isError: z.boolean().optional(),
  _meta: z.record(z.string(), z.unknown()).optional().catch(undefined),
});

/** @public A `CallToolResult`, loosely. */
export type ToolResult = z.infer<typeof ToolResultSchema>;

/**
 * A request a server makes of its client from inside a result: a form, a link,
 * a model's reply, the client's folders.
 */
export const InputRequestSchema = z.looseObject({
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

/** @public A request a server makes of its client from inside a result. */
export type WireInputRequest = z.infer<typeof InputRequestSchema>;

/** A result that asks for input before the request can finish (2026-07-28). */
export const InputRequiredSchema = z.looseObject({
  resultType: z.literal('input_required'),
  inputRequests: z.record(z.string(), InputRequestSchema).optional(),
  requestState: z.string().optional(),
});

/** @public The task states of SEP-2663. */
export const TaskStateSchema = z.enum([
  'working',
  'input_required',
  'completed',
  'failed',
  'cancelled',
]);

/** @public What `tools/call` answers: a result, or a task to wait on. */
export const CallResponseSchema = ToolResultSchema.extend({
  resultType: z.string().optional(),
  /** The task, from a 2026-07-28 server (`resultType: 'task'`). */
  taskId: z.string().min(1).optional(),
  /** The task, from a 2025-11-25 server. */
  task: z
    .looseObject({
      taskId: z.string().min(1),
    })
    .optional(),
});

/**
 * @public
 * A tool's `annotations`. Each hint is optional and a malformed one is
 * dropped, so a server's bad hint never costs it its tool.
 */
export const ToolAnnotationsSchema = z.looseObject({
  title: z.string().optional().catch(undefined),
  readOnlyHint: z.boolean().optional().catch(undefined),
  destructiveHint: z.boolean().optional().catch(undefined),
  idempotentHint: z.boolean().optional().catch(undefined),
  openWorldHint: z.boolean().optional().catch(undefined),
});

/** @public One tool, as `tools/list` describes it. */
export const ToolInfoSchema = z.looseObject({
  name: z.string().min(1),
  title: z.string().optional(),
  description: z.string().optional(),
  inputSchema: z.record(z.string(), z.unknown()),
  outputSchema: z.record(z.string(), z.unknown()).optional(),
  annotations: ToolAnnotationsSchema.optional().catch(undefined),
  execution: z
    .looseObject({
      taskSupport: z.string().optional(),
    })
    .optional(),
  _meta: ToolMetaSchema,
});

/** @public One tool, as `tools/list` describes it. */
export type ToolInfo = z.infer<typeof ToolInfoSchema>;

/** @public A page of `tools/list`. */
export const ToolListSchema = z.looseObject({
  tools: z.array(ToolInfoSchema),
  nextCursor: z.string().optional(),
});

/** @public One resource, as `resources/list` describes it. */
export const ResourceInfoSchema = z.looseObject({
  uri: z.string().min(1),
  name: z.string(),
  description: z.string().optional(),
  mimeType: z.string().optional(),
  _meta: ResourceMetaSchema,
});

/** @public One resource, as `resources/list` describes it. */
export type ResourceInfo = z.infer<typeof ResourceInfoSchema>;

/** @public A page of `resources/list`. */
export const ResourceListSchema = z.looseObject({
  resources: z.array(ResourceInfoSchema),
  nextCursor: z.string().optional(),
});

/** @public One resource template, as `resources/templates/list` describes it. */
export const ResourceTemplateSchema = z.looseObject({
  uriTemplate: z.string().min(1),
  name: z.string(),
  description: z.string().optional(),
  mimeType: z.string().optional(),
});

/** @public One resource template, as `resources/templates/list` describes it. */
export type ResourceTemplate = z.infer<typeof ResourceTemplateSchema>;

/** @public A page of `resources/templates/list`. */
export const ResourceTemplateListSchema = z.looseObject({
  resourceTemplates: z.array(ResourceTemplateSchema),
  nextCursor: z.string().optional(),
});

/** @public One prompt, as `prompts/list` describes it. */
export const PromptInfoSchema = z.looseObject({
  name: z.string().min(1),
  title: z.string().optional(),
  description: z.string().optional(),
  arguments: z
    .array(
      z.looseObject({
        name: z.string(),
        title: z.string().optional(),
        description: z.string().optional(),
        required: z.boolean().optional(),
      }),
    )
    .optional(),
});

/** @public One prompt, as `prompts/list` describes it. */
export type PromptInfo = z.infer<typeof PromptInfoSchema>;

/** @public A page of `prompts/list`. */
export const PromptListSchema = z.looseObject({
  prompts: z.array(PromptInfoSchema),
  nextCursor: z.string().optional(),
});

/** @public A `prompts/get` result. */
export const PromptResultSchema = z.looseObject({
  description: z.string().optional(),
  messages: z.array(
    z.looseObject({
      role: z.enum([
        'user',
        'assistant',
      ]),
      content: ContentBlockSchema,
    }),
  ),
});

/** @public A `prompts/get` result. */
export type PromptResult = z.infer<typeof PromptResultSchema>;

/** @public A `completion/complete` result. */
export const CompletionResultSchema = z.looseObject({
  completion: z.looseObject({
    values: z.array(z.string()),
    total: z.number().optional(),
    hasMore: z.boolean().optional(),
  }),
});

/** @public Suggested values for an argument. */
export type Completion = z.infer<typeof CompletionResultSchema>['completion'];

/** @public The contents of one resource. */
export const ResourceContentSchema = z.looseObject({
  uri: z.string(),
  mimeType: z.string().optional(),
  text: z.string().optional(),
  blob: z.string().optional(),
  _meta: ResourceMetaSchema,
});

/** @public The contents of one resource. */
export type ResourceContent = z.infer<typeof ResourceContentSchema>;

/** @public A `resources/read` result. */
export const ReadResourceResultSchema = z.looseObject({
  contents: z.array(ResourceContentSchema),
});

/** @public A task status, as `tasks/get` and `notifications/tasks/status` report it. */
export const TaskStatusSchema = z.looseObject({
  taskId: z.string().min(1),
  status: TaskStateSchema,
  statusMessage: z.string().optional(),
  progress: z
    .object({
      current: z.number(),
      total: z.number().optional(),
    })
    .optional(),
  inputRequests: z
    .record(
      z.string(),
      z.union([
        InputRequestSchema,
        // A server that puts the form straight in the map.
        z.looseObject({
          message: z.string(),
          requestedSchema: z.record(z.string(), z.unknown()).optional(),
        }),
      ]),
    )
    .optional(),
  result: ToolResultSchema.optional(),
  error: z
    .looseObject({
      code: z.unknown().optional(),
      message: z.string().optional(),
      details: z.unknown().optional(),
    })
    .optional(),
  pollIntervalMs: z.number().positive().optional(),
  /** The same, from a 2025-11-25 server. */
  pollInterval: z.number().positive().optional(),
});

/** @public A task status, as `tasks/get` reports it. */
export type WireTaskStatus = z.infer<typeof TaskStatusSchema>;

/** @public An empty result. */
export const EmptyResultSchema = z.looseObject({});

/** @public `noetic://identity`'s content. */
export const IdentitySchema = z.object({
  surface: z.string().min(1),
  instance: z.string().min(1),
  epoch: z.number().int().nonnegative().optional(),
});

/** @public `noetic.provision`'s structured result. */
export const ProvisionResultSchema = z.looseObject({
  instance: z.string().min(1),
});

//#endregion
