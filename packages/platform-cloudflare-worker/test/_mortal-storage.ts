/** The Worker storages, under an object that is killed at one of its writes. */

import { Database } from 'bun:sqlite';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/core';
import { createD1Storage } from '../src/d1-storage';
import { createDurableObjectStorage } from '../src/durable-object-storage';
import { fakeD1, fakeObjectSql } from './_helpers';

/** The Worker storages, each over a database that outlives the object. */
export const storages: Record<string, () => () => StorageAdapter> = {
  D1: () => {
    const db = new Database(':memory:');
    return () =>
      createD1Storage({
        database: fakeD1(db),
      });
  },
  'Durable Object SQL': () => {
    const db = new Database(':memory:');
    return () =>
      createDurableObjectStorage({
        sql: fakeObjectSql(db),
      });
  },
};

const never = <T>(): Promise<T> => new Promise<T>(() => {});

/** Counts writes, and dies at one of them: from then on nothing it does lands or comes back. */
export interface Life {
  writes: number;
  readonly dieAt: number;
}

export function isAlive(life: Life): boolean {
  return life.writes < life.dieAt;
}

/** Storage of an object that dies as its `life` says. */
export function mortal(storage: StorageAdapter, life: Life): StorageAdapter {
  const write = <T>(run: () => Promise<T>): Promise<T> => {
    life.writes += 1;
    return isAlive(life) ? run() : never<T>();
  };
  const read = <T>(run: () => Promise<T>): Promise<T> => (isAlive(life) ? run() : never<T>());
  const { swap, swapGuarded, deleteIf } = storage;
  assert(swap);
  return {
    get: (key) => read(() => storage.get(key)),
    list: (prefix) => read(() => storage.list(prefix)),
    set: (key, value) => write(() => storage.set(key, value)),
    delete: (key) => write(() => storage.delete(key)),
    swap: (key, prev, next) => write(() => swap.call(storage, key, prev, next)),
    ...(swapGuarded && {
      swapGuarded: (request) => write(() => swapGuarded.call(storage, request)),
    }),
    ...(deleteIf && {
      deleteIf: (request) => write(() => deleteIf.call(storage, request)),
    }),
  };
}

export const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
