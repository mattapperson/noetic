import type { WorkflowDocument, WorkflowNode } from '../schemas/workflow';
import type { CustomItem, CustomItemType } from './custom-item';
import type { FromJsonSchema } from './json-schema';

/** @public A value with every nested property and array made readonly, as `as const` gives. */
export type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends ReadonlyArray<infer E>
    ? ReadonlyArray<DeepReadonly<E>>
    : T extends object
      ? {
          readonly [K in keyof T]: DeepReadonly<T[K]>;
        }
      : T;

type JsonDeclaredItems<C> = {
  [N in keyof C]: C[N] extends {
    readonly type: infer T extends CustomItemType;
    readonly output: infer O;
  }
    ? CustomItem<
        T,
        C[N] extends {
          readonly event: infer E;
        }
          ? FromJsonSchema<E>
          : never,
        FromJsonSchema<O>
      >
    : never;
}[keyof C];

type Depth = readonly unknown[];

/**
 * Every custom item an `as const` workflow document declares, at its root, on any
 * node, or in an inline subflow, as `CustomItem`s typed from their JSON Schema. A
 * document typed as the plain `WorkflowDocument` (not a literal) declares none here;
 * its items are checked at run time only.
 * @public
 */
export type DocumentCustomItems<D> = WorkflowDocument extends D ? never : CollectItems<D>;

type CollectItems<D, L extends Depth = []> = L['length'] extends 16
  ? never
  : WorkflowNode extends D
    ? never
    : D extends ReadonlyArray<infer E>
      ? CollectItems<
          E,
          readonly [
            ...L,
            0,
          ]
        >
      : D extends object
        ?
            | (D extends {
                readonly customItems: infer C;
              }
                ? string extends keyof C
                  ? never
                  : JsonDeclaredItems<C>
                : never)
            | {
                [K in Exclude<keyof D, 'customItems'>]: CollectItems<
                  D[K],
                  readonly [
                    ...L,
                    0,
                  ]
                >;
              }[Exclude<keyof D, 'customItems'>]
        : never;
