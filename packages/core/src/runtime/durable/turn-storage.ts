import { storageGetMany } from '@noetic-tools/context';
import type { StorageAdapter } from '@noetic-tools/types';
import { isNoeticError, NoeticErrorImpl } from '@noetic-tools/types';

/** @internal What to throw for a failure of storage: a Noetic error stays as it is. */
export function ledgerWriteFailed(executionId: string, path: string, error: unknown): unknown {
  return isNoeticError(error)
    ? error
    : new NoeticErrorImpl({
        kind: 'ledger_write_failed',
        executionId,
        path,
        cause: error instanceof Error ? error : new Error(String(error)),
      });
}

/**
 * @internal
 * `storage`, whose failures cut the turn they come up in instead of failing the step at hand:
 * the step has not failed, storage has (spec 23 § One writer per turn, Fail-stop). `turnOf`
 * names the execution whose turn a key is read or written for. For `undefined` the error stays
 * as it is: a turn without a lease is not cut and run again, so its step may at least be retried.
 */
export function turnStorage(
  storage: StorageAdapter,
  turnOf: (key: string) => string | undefined,
): StorageAdapter {
  const attempt = async <T>(key: string, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      const executionId = turnOf(key);
      throw executionId === undefined ? error : ledgerWriteFailed(executionId, key, error);
    }
  };
  const { swap, swapGuarded } = storage;
  return {
    get: (key) => attempt(key, () => storage.get(key)),
    set: (key, value) => attempt(key, () => storage.set(key, value)),
    delete: (key) => attempt(key, () => storage.delete(key)),
    list: (prefix) => attempt(prefix, () => storage.list(prefix)),
    ...(storage.getMany && {
      getMany: <T>(keys: string[]): Promise<Map<string, T>> =>
        attempt(keys[0] ?? '', () => storageGetMany<T>(storage, keys)),
    }),
    ...(swap && {
      swap: (key, previous, next) => attempt(key, () => swap.call(storage, key, previous, next)),
    }),
    ...(swapGuarded && {
      swapGuarded: (write) => attempt(write.key, () => swapGuarded.call(storage, write)),
    }),
  };
}
