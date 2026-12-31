/**
 * The wire vocabulary of the Events extension (SEP-3415), which is still beta.
 * Every name and shape the bridge takes from it is in this file, checked
 * against `specification/beta/events/events.mdx` and `schema/beta/schema.ts`
 * of https://github.com/modelcontextprotocol/ext-events at
 * `EVENTS_SPECIFICATION_COMMIT`.
 *
 * `events/list` lists event types, each naming the delivery modes it offers.
 * Poll: `events/poll { name, arguments?, cursor }` → `{ events, cursor,
 * truncated, hasMore, nextPollMs }`; a subscription that ended answers with a
 * JSON-RPC error. Push: `events/stream` stays open, and
 * `notifications/events/{active,event,heartbeat,error,terminated}` name their
 * stream by the request's id under `_meta[SUBSCRIPTION_META]`. Webhook:
 * `events/subscribe` with `delivery: { mode, url, secret }` → `{ id,
 * refreshBefore, cursor, truncated }`, then Standard Webhooks POSTs whose body
 * is an event, or a control envelope with a `type` (`gap`, `terminated`,
 * `verification`); `events/unsubscribe { name, arguments?, delivery: { url } }`
 * ends it. A wire event is `{ eventId, name, timestamp, data, cursor? }`;
 * `actionId` is Noetic's addition. A cursor left out is the same as `null`.
 */

import { z } from 'zod';

//#region Names

/** @public The commit of the beta specification this file was checked against. */
export const EVENTS_SPECIFICATION_COMMIT = '537c03d0815f422ce2b347651185164d53abbd32';

/** @public The MCP `extensions` capability key of the Events extension (SEP-3415). */
export const EVENTS_EXTENSION = 'io.modelcontextprotocol/events';

/** @public The extension's request methods. */
export const EventsMethod = {
  List: 'events/list',
  Stream: 'events/stream',
  Subscribe: 'events/subscribe',
  Poll: 'events/poll',
  Unsubscribe: 'events/unsubscribe',
} as const;

/** @public The extension's notifications. */
export const EventsNotification = {
  ListChanged: 'notifications/events/list_changed',
  Active: 'notifications/events/active',
  Event: 'notifications/events/event',
  Heartbeat: 'notifications/events/heartbeat',
  Error: 'notifications/events/error',
  Terminated: 'notifications/events/terminated',
} as const;

/** @public How a server delivers events. */
export type EventDelivery = 'push' | 'webhook' | 'poll';

/** @public The `_meta` key a push notification names its `events/stream` request under. */
export const SUBSCRIPTION_META = 'io.modelcontextprotocol/subscriptionId';

/** @public The header a webhook delivery names its subscription in. */
export const SUBSCRIPTION_HEADER = 'x-mcp-subscription-id';

//#endregion

//#region Schemas

const DeliverySchema = z.enum([
  'push',
  'webhook',
  'poll',
]);

/**
 * @public One event type, as `events/list` describes it. `replay`, `sense` and
 * `thread` are Noetic's additions.
 */
export const EventInfoSchema = z.looseObject({
  name: z.string().min(1),
  description: z.string().optional(),
  delivery: z.array(DeliverySchema).optional(),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
  payloadSchema: z.record(z.string(), z.unknown()).optional(),
  replay: z
    .enum([
      'durable',
      'live',
      'none',
    ])
    .optional(),
  sense: z.string().optional(),
  thread: z.string().optional(),
});

/** @public One event type, as `events/list` describes it. */
export type EventInfo = z.infer<typeof EventInfoSchema>;

/** @public A page of `events/list`. */
export const EventListSchema = z.looseObject({
  events: z.array(EventInfoSchema),
  nextCursor: z.string().optional(),
});

/** @public One event on the wire. */
export const WireEventSchema = z.looseObject({
  eventId: z.string().min(1),
  name: z.string().min(1),
  timestamp: z.string(),
  data: z.unknown(),
  cursor: z.string().nullish(),
  actionId: z.string().optional(),
});

/** @public One event on the wire. */
export type WireEvent = z.infer<typeof WireEventSchema>;

/** @public Why a subscription ended, or what went wrong on it. */
export const WireErrorSchema = z.looseObject({
  code: z.number().optional(),
  message: z.string(),
  data: z.unknown().optional(),
});

/** @public An `events/poll` result. */
export const PollResultSchema = z.looseObject({
  events: z.array(WireEventSchema),
  cursor: z.string().nullish(),
  /** The server started later than the cursor asked: events may be missing. */
  truncated: z.boolean().optional(),
  /** More is ready: poll again at once. */
  hasMore: z.boolean().optional(),
  nextPollMs: z.number().nonnegative().optional(),
});

/** Names the `events/stream` request a push notification belongs to. */
const StreamMetaSchema = z.looseObject({
  [SUBSCRIPTION_META]: z.union([
    z.string(),
    z.number(),
  ]),
});

/** @public `notifications/events/active`: the stream is confirmed, or has skipped ahead. */
export const StreamActiveParamsSchema = z.looseObject({
  cursor: z.string().nullish(),
  truncated: z.boolean().optional(),
  heartbeatMs: z.number().positive().optional(),
  _meta: StreamMetaSchema,
});

/** @public `notifications/events/event`: one event on a stream. */
export const StreamEventParamsSchema = WireEventSchema.extend({
  _meta: StreamMetaSchema,
});

/** @public `notifications/events/heartbeat`: the stream is alive, and how far it has read. */
export const StreamHeartbeatParamsSchema = z.looseObject({
  cursor: z.string().nullish(),
  _meta: StreamMetaSchema,
});

/** @public `notifications/events/error` and `notifications/events/terminated`. */
export const StreamErrorParamsSchema = z.looseObject({
  error: WireErrorSchema,
  _meta: StreamMetaSchema,
});

/** @public An `events/subscribe` result. */
export const SubscribeResultSchema = z.looseObject({
  id: z.string().min(1),
  /** When to subscribe again by; `null` for a subscription that does not expire. */
  refreshBefore: z.string().nullish(),
  cursor: z.string().nullish(),
  truncated: z.boolean().optional(),
});

/** @public A webhook body that is not an event: it has a `type`. */
export const WebhookControlSchema = z.discriminatedUnion('type', [
  z.looseObject({
    type: z.literal('gap'),
    cursor: z.string().nullish(),
  }),
  z.looseObject({
    type: z.literal('terminated'),
    error: WireErrorSchema,
  }),
  z.looseObject({
    type: z.literal('verification'),
    challenge: z.string().min(1),
  }),
]);

//#endregion
