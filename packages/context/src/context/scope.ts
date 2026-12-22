import type { Context, ContextScope, ExecutionContext } from '@noetic-tools/types';

export function resolveScopeKey(
  scope: ContextScope,
  ctx: Pick<ExecutionContext, 'threadId' | 'resourceId' | 'executionId' | 'layerStateId'>,
): string {
  switch (scope) {
    case 'thread':
      return ctx.threadId;
    case 'resource':
      return ctx.resourceId ?? ctx.threadId;
    case 'global':
      return '__global__';
    case 'execution':
      return ctx.layerStateId ?? ctx.executionId;
  }
}

/** Key for the layer state store, leaving the public execution id intact. */
export function layerStateId(
  ctx: Pick<Context, 'id' | 'contextNamespace'> &
    Partial<Pick<Context, 'threadId' | 'parent'>> & {
      namespaceBoundaryId?: string;
    },
): string {
  if (ctx.contextNamespace === undefined) {
    return ctx.id;
  }
  if (ctx.namespaceBoundaryId !== undefined) {
    return layerKey(ctx.namespaceBoundaryId, ctx.contextNamespace);
  }
  let owner = ctx;
  while (owner.parent && owner.parent.threadId === ctx.threadId) {
    owner = owner.parent;
  }
  return layerKey(owner.id, ctx.contextNamespace);
}

export function layerKey(key: string, namespace?: string): string {
  return namespace === undefined
    ? key
    : 'context:' +
        JSON.stringify([
          key,
          namespace,
        ]);
}

/** @internal Whether this key names a namespace within the given scope. */
export function namesScope(key: string, scope: string): boolean {
  return key.startsWith(`context:[${JSON.stringify(scope)},`);
}
