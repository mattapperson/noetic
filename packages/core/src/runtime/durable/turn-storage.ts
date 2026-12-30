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
 * What to throw when it could not be put on record that the call of `name` begins: the call was not
 * made, so the step has not failed and all of it can be tried again.
 */
export function notBegun(
  at: {
    executionId: string;
    path: string;
    name: string;
  },
  error: unknown,
): unknown {
  if (isNoeticError(error) && error.noeticError.kind !== 'ledger_write_failed') {
    return error;
  }
  const cause =
    isNoeticError(error) && error.noeticError.kind === 'ledger_write_failed'
      ? error.noeticError.cause
      : error;
  const said = cause instanceof Error ? cause.message : String(cause);
  return new NoeticErrorImpl({
    kind: 'ledger_write_failed',
    executionId: at.executionId,
    path: at.path,
    cause: new Error(`'${at.name}' was not called, as that could not be put on record: ${said}`, {
      cause,
    }),
  });
}

/**
 * @internal
 * Does what tidies away the notes about an action that is over. What the action came to stands though
 * storage fails here: at worst a person is asked about a note that is left. Storage that fails once is
 * tried again, so `work` can run twice.
 */
export async function tidyUp(work: () => Promise<unknown>): Promise<void> {
  for (let tries = 0; tries < 2; tries += 1) {
    try {
      await work();
      return;
    } catch (error) {
      if (!isStorageFailure(error)) {
        throw error;
      }
    }
  }
}

/** `storage`, with `attempt` around the work of each call, which is for `key`. */
function around(
  storage: StorageAdapter,
  attempt: <T>(key: string, work: () => Promise<T>) => Promise<T>,
): StorageAdapter {
  const { getMany, swap, swapGuarded, deleteIf } = storage;
  return {
    get: (key) => attempt(key, () => storage.get(key)),
    set: (key, value) => attempt(key, () => storage.set(key, value)),
    delete: (key) => attempt(key, () => storage.delete(key)),
    list: (prefix) => attempt(prefix, () => storage.list(prefix)),
    ...(getMany && {
      getMany: <T>(keys: string[]): Promise<Map<string, T>> =>
        attempt(keys[0] ?? '', () => (getMany<T>).call(storage, keys)),
    }),
    ...(swap && {
      swap: (key, previous, next) => attempt(key, () => swap.call(storage, key, previous, next)),
    }),
    ...(swapGuarded && {
      swapGuarded: (write) => attempt(write.key, () => swapGuarded.call(storage, write)),
    }),
    ...(deleteIf && {
      deleteIf: (write) => attempt(write.key, () => deleteIf.call(storage, write)),
    }),
  };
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
  return around(storage, async (key, work) => {
    try {
      return await work();
    } catch (error) {
      const executionId = turnOf(key);
      throw executionId === undefined ? error : ledgerWriteFailed(executionId, key, error);
    }
  });
}

/** What storage threw, under a harness that uses `notingFailures`. */
const failures = new WeakSet<object>();

/** What stands for each adapter: harnesses over one adapter share it, as its writers queue by it. */
const noting = new WeakMap<StorageAdapter, StorageAdapter>();

/** @internal `storage`, whose failures `isStorageFailure` knows from those of anything else. */
export function notingFailures(storage: StorageAdapter): StorageAdapter {
  const known = noting.get(storage);
  if (known) {
    return known;
  }
  const noted = around(storage, async (_key, work) => {
    try {
      return await work();
    } catch (error) {
      if (typeof error === 'object' && error !== null) {
        failures.add(error);
      }
      throw error;
    }
  });
  noting.set(storage, noted);
  // Handed on to another harness, it stands for itself.
  noting.set(noted, noted);
  return noted;
}

/** @internal Whether it was storage that failed, which can be over the next time. */
export function isStorageFailure(error: unknown): boolean {
  if (isNoeticError(error)) {
    return error.noeticError.kind === 'ledger_write_failed';
  }
  return typeof error === 'object' && error !== null && failures.has(error);
}
