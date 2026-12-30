import type { StorageAdapter, StorageGuard } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';

//#region Public API

/** @public Options for `createInMemoryStorage`. */
export interface CreateInMemoryStorageOptions {
  /**
   * Implement `swap`, so harnesses sharing this storage take turn leases (spec 23
   * § One writer per turn). Off by default: the Map lives in one process, where a
   * lease only matters to a test that puts two harnesses on one storage.
   */
  swap?: boolean;
}

/**
 * @public Process-local, Map-backed StorageAdapter.
 *
 * The default when no storage is configured on AgentHarness. State lives only
 * for the lifetime of the Map (i.e., this harness instance). Durable backends
 * must be supplied explicitly by the caller.
 */
export function createInMemoryStorage(options?: CreateInMemoryStorageOptions): StorageAdapter {
  const store = new Map<string, unknown>();
  const base = inMemoryAdapter(store);
  if (!options?.swap) {
    return base;
  }
  // Single-threaded: nothing runs between the checks and the write.
  async function swap<T>(
    key: string,
    prev: T | null,
    next: T,
    guard?: StorageGuard,
  ): Promise<boolean> {
    const stored = store.get(key);
    const matches =
      prev === null ? stored === undefined : JSON.stringify(stored) === JSON.stringify(prev);
    if (!matches || (guard && !guard.check(store.get(guard.key) ?? null))) {
      return false;
    }
    store.set(key, next);
    return true;
  }
  async function deleteIf<T>({
    key,
    prev,
    guard,
  }: {
    key: string;
    prev: T;
    guard?: StorageGuard;
  }): Promise<boolean> {
    const stored = store.get(key);
    if (
      stored === undefined ||
      JSON.stringify(stored) !== JSON.stringify(prev) ||
      (guard && !guard.check(store.get(guard.key) ?? null))
    ) {
      return false;
    }
    store.delete(key);
    return true;
  }
  return {
    ...base,
    swap,
    swapGuarded: ({ key, prev, next, guard }) => swap(key, prev, next, guard),
    deleteIf,
  };
}

function inMemoryAdapter(store: Map<string, unknown>): StorageAdapter {
  return {
    async get<T>(key: string): Promise<T | null> {
      const val = store.get(key);
      if (val === undefined) {
        return null;
      }
      return frameworkCast<T>(val);
    },
    async set<T>(key: string, value: T): Promise<void> {
      store.set(key, value);
    },
    async delete(key: string): Promise<void> {
      store.delete(key);
    },
    async list(prefix: string): Promise<string[]> {
      return [
        ...store.keys(),
      ].filter((k) => k.startsWith(prefix));
    },
    async getMany<T>(keys: string[]): Promise<Map<string, T>> {
      const found = new Map<string, T>();
      for (const key of keys) {
        const val = store.get(key);
        if (val === undefined) {
          continue;
        }
        found.set(key, frameworkCast<T>(val));
      }
      return found;
    },
  };
}

//#endregion
