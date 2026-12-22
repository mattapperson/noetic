import type { StandardSchemaV1 } from '@standard-schema/spec';
import type { FrameworkStreamEvent } from './harness-result';
import type { FromJsonSchema, JsonSchema } from './json-schema';
import type { InferSchemaOutput } from './schema';

//#region Custom Item

type Simplify<T> = {
  [K in keyof T]: T[K];
} & {};

/** @public A custom item's schema: any Standard Schema (Zod, Valibot, …) or a JSON Schema object. */
export type ItemShape = StandardSchemaV1 | JsonSchema;

/** @public The value an `ItemShape` describes. */
export type InferShape<S> = S extends StandardSchemaV1
  ? InferSchemaOutput<S>
  : S extends JsonSchema
    ? FromJsonSchema<S>
    : never;

/** @public An extension item type, named `prefix:name` after the Open Responses convention. */
export type CustomItemType = `${string}:${string}`;

/**
 * A declared custom item (spec 34): what a workflow may emit besides the standard
 * items. `E` is an event's payload, `O` the final item's own fields. Build one with
 * `customItem()`.
 * @public
 */
export interface CustomItem<T extends CustomItemType = CustomItemType, E = unknown, O = unknown> {
  readonly type: T;
  readonly description?: string;
  /** Validates each event. Absent when the item has no events. */
  readonly event?: StandardSchemaV1<unknown, E>;
  /** Validates the final item's fields. */
  readonly output: StandardSchemaV1<unknown, O>;
}

/** @public Declared custom items, by the name steps emit them under. */
export type CustomItemMap = {
  readonly [name: string]: CustomItem;
};

/** @public The final form of a custom item: its fields plus the `id` and `type` the runtime adds. */
export type CustomItemOf<C> =
  C extends CustomItem<infer T, unknown, infer O>
    ? Simplify<
        {
          id: string;
          type: T;
        } & O
      >
    : never;

/** @public One event of a custom item, tied to its final item by `id`. */
export type CustomItemEventOf<C> =
  C extends CustomItem<infer T, infer E, unknown>
    ? {
        id: string;
        type: T;
        event: E;
      }
    : never;

/**
 * A custom item as `getItemStream()` yields it: each event in progress, then the
 * final item. `isComplete` tells them apart; both carry the same `id`.
 * @public
 */
export type CustomStreamingItem<C> =
  | (CustomItemEventOf<C> & {
      isComplete: false;
    })
  | (CustomItemOf<C> & {
      isComplete: true;
    });

/** @public The raw `custom_item_event` framework event `getFullStream()` yields for each event. */
export type CustomItemStreamEvent<C> = FrameworkStreamEvent & {
  readonly data: CustomItemEventOf<C>;
};

/**
 * The declared custom items in `T`, or none when `T` is the wide `CustomItem` that an
 * undeclared step carries.
 * @public
 */
export type DeclaredItems<T> = CustomItem extends T ? never : T;

/**
 * The type-only brand that carries the custom items a step can emit, so a harness can
 * read them off its `agentGraph`. Kept apart from `customItems`, whose wide
 * `CustomItemMap` type every step shares.
 * @public
 */
export interface CustomItemsBrand<C> {
  readonly '~customItems'?: C;
}

//#endregion

//#region Guards

/**
 * The members of `V` that are `U`, or `V & U` when none are: a typed harness's
 * results hold the custom members already, an untyped value gains them.
 */
type Narrowed<V, U> = [
  Extract<V, U>,
] extends [
  never,
]
  ? V & U
  : Extract<V, U>;

/**
 * Narrows a harness result to one declared custom item: an item from
 * `getItemStream()` to that item's events or final form, an item from
 * `getAgentResponse()` to its final form. Comparing `item.type` alone cannot narrow
 * it, because standard server-tool items share the `prefix:name` type space.
 * @public
 */
export function isCustomItem<V, C extends CustomItem>(
  value: V,
  item: C,
): value is Narrowed<V, CustomItemOf<C> | CustomStreamingItem<C>> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    value.type === item.type &&
    'id' in value
  );
}

/**
 * Narrows a `getFullStream()` event to one declared custom item's raw
 * `custom_item_event`, typing its `data.event`.
 * @public
 */
export function isCustomItemEvent<V extends FrameworkStreamEvent | object, C extends CustomItem>(
  event: V,
  item: C,
): event is Narrowed<V, CustomItemStreamEvent<C>> {
  if (!('type' in event) || typeof event.type !== 'string') {
    return false;
  }
  if (!event.type.endsWith(':custom_item_event') || !('data' in event)) {
    return false;
  }
  const data = event.data;
  return typeof data === 'object' && data !== null && 'type' in data && data.type === item.type;
}

//#endregion
