/**
 * A JSON Schema object. Write it `as const` to give `FromJsonSchema` its literal
 * shape; a schema typed as plain `JsonSchema` maps to `Record<string, unknown>`.
 * @public
 */
export type JsonSchema = {
  readonly [key: string]: unknown;
};

type JsonPrimitive = {
  string: string;
  number: number;
  integer: number;
  boolean: boolean;
  null: null;
};

type FromTypeName<T> = T extends keyof JsonPrimitive ? JsonPrimitive[T] : unknown;

type Simplify<T> = {
  [K in keyof T]: T[K];
} & {};

type FromProperties<P, R> = Simplify<
  {
    -readonly [K in keyof P as K extends R ? K : never]: FromJsonSchema<P[K]>;
  } & {
    -readonly [K in keyof P as K extends R ? never : K]?: FromJsonSchema<P[K]>;
  }
>;

type FromObject<S> = S extends {
  readonly properties: infer P;
}
  ? FromProperties<
      P,
      S extends {
        readonly required: ReadonlyArray<infer R>;
      }
        ? R
        : never
    >
  : Record<string, unknown>;

type FromTyped<S, T> = T extends 'object'
  ? FromObject<S>
  : T extends 'array'
    ? S extends {
        readonly items: infer I;
      }
      ? FromJsonSchema<I>[]
      : unknown[]
    : FromTypeName<T>;

/**
 * The type an `as const` JSON Schema describes. Covers primitives, `enum`, `const`,
 * arrays, objects (with `required`), `anyOf`/`oneOf`, and `type` arrays; anything
 * else is `unknown`, which validation still checks at run time. See spec 34.
 * @public
 */
export type FromJsonSchema<S> = string extends keyof S
  ? Record<string, unknown>
  : S extends {
        readonly const: infer C;
      }
    ? C
    : S extends {
          readonly enum: ReadonlyArray<infer E>;
        }
      ? E
      : S extends {
            readonly anyOf: ReadonlyArray<infer A>;
          }
        ? FromJsonSchema<A>
        : S extends {
              readonly oneOf: ReadonlyArray<infer A>;
            }
          ? FromJsonSchema<A>
          : S extends {
                readonly type: ReadonlyArray<infer T>;
              }
            ? FromTyped<S, T>
            : S extends {
                  readonly type: infer T;
                }
              ? FromTyped<S, T>
              : unknown;
