import type {
  Context,
  ContextScope,
  ExecutionContext,
  ScopedStorage,
  StorageAdapter,
  StorageGuard,
} from '@noetic-tools/types';

import { storageGetMany } from './storage-batch';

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

export function createScopedStorage(
  storage: StorageAdapter,
  layerId: string,
  scope:
    | string
    | {
        key: string;
        namespace?: string;
        guard?: StorageGuard;
      },
): ScopedStorage {
  const {
    key: scopeKey,
    namespace,
    guard,
  } = typeof scope === 'string'
    ? {
        key: scope,
      }
    : scope;
  if (namespace !== undefined) {
    const key = `layer-contexts/${encodeURIComponent(JSON.stringify(layerId))}/${encodeURIComponent(JSON.stringify(scopeKey))}/${encodeURIComponent(JSON.stringify(namespace))}`;
    return namedStorage(storage, key, guard);
  }
  if (guard) {
    throw new Error('A storage guard requires a context name.');
  }
  const prefix = `layers/${layerId}/${scopeKey}/`;
  return {
    async get<T>(key: string): Promise<T | null> {
      return storage.get<T>(`${prefix}${key}`);
    },
    async set<T>(key: string, value: T): Promise<void> {
      return storage.set(`${prefix}${key}`, value);
    },
    async delete(key: string): Promise<void> {
      return storage.delete(`${prefix}${key}`);
    },
    async list(keyPrefix?: string): Promise<string[]> {
      const fullPrefix = keyPrefix ? `${prefix}${keyPrefix}` : prefix;
      const keys = await storage.list(fullPrefix);
      return keys.map((k) => (k.startsWith(prefix) ? k.slice(prefix.length) : k));
    },
    async getMany<T>(keys: string[]): Promise<Map<string, T>> {
      const scoped = await storageGetMany<T>(
        storage,
        keys.map((k) => `${prefix}${k}`),
      );
      // Hand back the keys the caller passed in, not the namespaced ones —
      // `list` already strips the prefix and a layer never sees it otherwise.
      const unscoped = new Map<string, T>();
      for (const [key, value] of scoped) {
        unscoped.set(key.startsWith(prefix) ? key.slice(prefix.length) : key, value);
      }
      return unscoped;
    },
  };
}

const localWrites = new WeakMap<StorageAdapter, Map<string, Promise<void>>>();

/** Store a layer's named keys together so both set and delete can use the writer fence. */
function namedStorage(storage: StorageAdapter, key: string, guard?: StorageGuard): ScopedStorage {
  const read = () => storage.get<Record<string, unknown>>(key);
  const guarded = storage.swapGuarded?.bind(storage);
  const swap =
    guard && guarded
      ? (prev: Record<string, unknown> | null, next: Record<string, unknown>) =>
          guarded({
            key,
            prev,
            next,
            guard,
          })
      : storage.swap?.bind(storage, key);

  async function write(change: (record: Record<string, unknown>) => void): Promise<void> {
    if (guard && !guarded) {
      throw new Error('A context guard requires guarded storage.');
    }
    if (swap) {
      for (;;) {
        const prev = await read();
        const next = {
          ...prev,
        };
        change(next);
        if (await swap(prev, next)) {
          return;
        }
        if (guard && !guard.check(await storage.get(guard.key))) {
          throw new Error('The context writer no longer holds the lease.');
        }
      }
    }
    const pending = localWrites.get(storage) ?? new Map<string, Promise<void>>();
    localWrites.set(storage, pending);
    const next = (pending.get(key) ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        const record = {
          ...(await read()),
        };
        change(record);
        await storage.set(key, record);
      });
    pending.set(key, next);
    try {
      await next;
    } finally {
      if (pending.get(key) === next) {
        pending.delete(key);
      }
    }
  }

  return {
    async get<T>(name: string): Promise<T | null> {
      const record = await storage.get<Record<string, T>>(key);
      return record && Object.hasOwn(record, name) ? structuredClone(record[name] ?? null) : null;
    },
    async set<T>(name: string, value: T) {
      const copy = structuredClone(value);
      return write((record) =>
        Object.defineProperty(record, name, {
          value: copy,
          enumerable: true,
          configurable: true,
          writable: true,
        }),
      );
    },
    delete(name: string) {
      return write((record) => {
        delete record[name];
      });
    },
    async list(prefix = '') {
      return Object.keys((await read()) ?? {}).filter((name) => name.startsWith(prefix));
    },
    async getMany<T>(names: string[]) {
      const record = await storage.get<Record<string, T>>(key);
      const found = new Map<string, T>();
      for (const name of names) {
        const value = record && Object.hasOwn(record, name) ? record[name] : undefined;
        if (value !== null && value !== undefined) {
          found.set(name, structuredClone(value));
        }
      }
      return found;
    },
  };
}
