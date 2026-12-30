/** Storage as a host sees it that stalls in the middle of its work. */

import type { StorageAdapter } from '@noetic-tools/types';
import { gate } from '../interpreter/_path-fixtures';
import { isCleared } from './_stored-thread';

/** What a host is about to do to storage. A record is cleared by a mark in its place, or deleted. */
export interface Operation {
  readonly name: 'read' | 'write' | 'clear' | 'delete' | 'list';
  readonly key: string;
}

/** Storage as a host sees it that stalls before the first operation that `picks` accepts. */
export function holding(storage: StorageAdapter, picks: (operation: Operation) => boolean) {
  const [reached, released] = [
    gate(),
    gate(),
  ];
  let isHeld = false;
  const reach = async (operation: Operation): Promise<void> => {
    if (!isHeld && picks(operation)) {
      isHeld = true;
      reached.open();
      await released.promise;
    }
  };
  const { swap, swapGuarded, deleteIf } = storage;
  const adapter: StorageAdapter = {
    ...storage,
    get: async (key) => {
      await reach({
        name: 'read',
        key,
      });
      return storage.get(key);
    },
    list: async (prefix) => {
      await reach({
        name: 'list',
        key: prefix,
      });
      return storage.list(prefix);
    },
    set: async (key, value) => {
      await reach({
        name: 'write',
        key,
      });
      await storage.set(key, value);
    },
    delete: async (key) => {
      await reach({
        name: 'delete',
        key,
      });
      await storage.delete(key);
    },
    ...(swap && {
      swap: async (key, prev, next) => {
        await reach({
          name: isCleared(next) ? 'clear' : 'write',
          key,
        });
        return swap(key, prev, next);
      },
    }),
    ...(swapGuarded && {
      swapGuarded: async (write) => {
        await reach({
          name: isCleared(write.next) ? 'clear' : 'write',
          key: write.key,
        });
        return swapGuarded(write);
      },
    }),
    ...(deleteIf && {
      deleteIf: async (write) => {
        await reach({
          name: 'delete',
          key: write.key,
        });
        return deleteIf(write);
      },
    }),
  };
  return {
    adapter,
    reached: reached.promise,
    release: released.open,
  };
}
