/** Workers over one thread's storage, whose model replies when a test says so. */

import { afterEach, beforeEach } from 'bun:test';
import type { StorageAdapter } from '@noetic-tools/context';
import type { ContextData, DeliveryMode, Item } from '@noetic-tools/types';
import { callModel } from '../../src/builders/step-builders';
import { AgentHarness } from '../../src/harness/agent-harness';
import { LOOKING } from '../../src/runtime/durable/parking';
import { leaseKey } from '../../src/runtime/durable/turn-lease';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { sleep, textOnlyResponse } from '../_helpers';

export const THREAD = {
  threadId: 't',
};
/** `none` keeps nothing, `plain` cannot compare and set, `swap` is like D1 and `guarded` like a Durable Object. */
export const STORAGES = [
  'none',
  'plain',
  'swap',
  'guarded',
] as const;
export type Storage = (typeof STORAGES)[number];

/** What a store of JSON text gives back for `value`: a file, a row or an object has no more. */
const asJson = <T>(value: T): T => JSON.parse(JSON.stringify(value));

export function storageOf(kind: Exclude<Storage, 'none'>): StorageAdapter;
export function storageOf(kind: Storage): StorageAdapter | undefined;
export function storageOf(kind: Storage): StorageAdapter | undefined {
  const {
    swap: change,
    swapGuarded: changeGuarded,
    ...memory
  } = createInMemoryStorage({
    swap: true,
  });
  const plain: StorageAdapter = {
    ...memory,
    set: (key, value) => memory.set(key, asJson(value)),
  };
  const swap: StorageAdapter['swap'] =
    change && ((key, prev, next) => change(key, prev, asJson(next)));
  const swapGuarded: StorageAdapter['swapGuarded'] =
    changeGuarded &&
    ((write) =>
      changeGuarded({
        ...write,
        next: asJson(write.next),
      }));
  return {
    none: undefined,
    plain,
    swap: {
      ...plain,
      swap,
    },
    guarded: {
      ...plain,
      swap,
      swapGuarded,
    },
  }[kind];
}

/** Have another host hold the thread's lease until `heldUntil`: `0` hands it back. */
export const leaseElsewhere = (
  storage: StorageAdapter,
  heldUntil = Date.now() + 1e6,
  rest?: object,
): Promise<void> =>
  storage.set(leaseKey(THREAD.threadId), {
    ...rest,
    term: 9,
    holder: 'elsewhere',
    heldUntil,
  });

/** Has steps wait only shortly for others to come to what is on record, in each test of the file. */
export function quickLooks(quietMs = 60): void {
  const usual = LOOKING.quietMs;
  beforeEach(() => {
    LOOKING.quietMs = quietMs;
  });
  afterEach(() => {
    LOOKING.quietMs = usual;
  });
}

type Before = (key: string, next?: unknown) => unknown;

/** `storage` with something to wait for before each operation. `next` is what it writes. */
export function gated(storage: StorageAdapter, before: Before): StorageAdapter {
  const { swap, swapGuarded } = storage;
  return {
    get: async (key) => {
      await before(key);
      return storage.get(key);
    },
    set: async (key, value) => {
      await before(key, value);
      return storage.set(key, value);
    },
    delete: async (key) => {
      await before(key);
      return storage.delete(key);
    },
    list: async (prefix) => {
      await before(prefix);
      return storage.list(prefix);
    },
    ...(swap && {
      swap: async (key, prev, next) => {
        await before(key, next);
        return swap(key, prev, next);
      },
    }),
    ...(swapGuarded && {
      swapGuarded: async (change) => {
        await before(change.key, change.next);
        return swapGuarded(change);
      },
    }),
  };
}

/** `storage` for a host whose operation `at`, counted from `arm`, waits until `goOn`. */
export function waitingAt(storage: StorageAdapter): {
  storage: StorageAdapter;
  arm: (at: number) => void;
  reached: Promise<true>;
  goOn: () => void;
} {
  let left = 0;
  const reached = Promise.withResolvers<true>();
  const release = Promise.withResolvers<void>();
  return {
    storage: gated(storage, async () => {
      left -= 1;
      if (left === 0) {
        reached.resolve(true);
        await release.promise;
      }
    }),
    arm: (at) => {
      left = at;
    },
    reached: reached.promise,
    goOn: release.resolve,
  };
}

/** What happens at the operation: it fails, before it lands or after, or the host dies once it landed. */
export const FAULTS = [
  'fails',
  'lands and fails',
  'is the last of its host',
] as const;

export type Fault = (typeof FAULTS)[number];

interface FaultyStorage {
  readonly storage: StorageAdapter;
  /** Have the operation with this number from now go wrong. */
  arm(at: number): void;
  /** Whether it was reached. */
  isHit(): boolean;
  disarm(): void;
  die(): void;
}

/** `storage` as a host sees it, with one operation that goes wrong. */
export function faulty(storage: StorageAdapter, fault: Fault): FaultyStorage {
  let left = 0;
  let isHit = false;
  let isDead = false;
  const never = new Promise<never>(() => undefined);
  const guard = async <V>(run: () => Promise<V>): Promise<V> => {
    if (isDead) {
      return never;
    }
    left -= 1;
    const isNow = left === 0;
    isHit ||= isNow;
    if (isNow && fault === 'fails') {
      throw new Error('disk');
    }
    const value = await run();
    if (isNow && fault === 'lands and fails') {
      throw new Error('disk');
    }
    isDead ||= isNow;
    return isDead ? never : value;
  };
  const { swap, swapGuarded } = storage;
  return {
    storage: {
      get: (key) => guard(() => storage.get(key)),
      set: (key, value) => guard(() => storage.set(key, value)),
      delete: (key) => guard(() => storage.delete(key)),
      list: (prefix) => guard(() => storage.list(prefix)),
      ...(swap && {
        swap: (key, prev, next) => guard(() => swap(key, prev, next)),
      }),
      ...(swapGuarded && {
        swapGuarded: (change) => guard(() => swapGuarded(change)),
      }),
    },
    arm: (at) => {
      left = at;
    },
    isHit: () => isHit,
    disarm: () => {
      left = 0;
    },
    die: () => {
      isDead = true;
    },
  };
}

/** Whether the model is asked to answer `m-1`: it is the last thing that was said. */
const isAsked = (items: ReadonlyArray<Item>): boolean =>
  JSON.stringify(items.at(-1)).includes('"m-1"');

/** A Worker whose model does not reply before it is told to. Once it is dead, storage no longer answers it. */
export class Worker {
  readonly #asked = Promise.withResolvers<void>();
  readonly #reply = Promise.withResolvers<void>();
  readonly asked = this.#asked.promise;
  readonly harness: AgentHarness;
  /** For each time the model was asked, whether that was for `m-1`. */
  readonly calls: boolean[] = [];
  /** What it was last asked with, as JSON. */
  input = '';
  isDead = false;
  #isHeld = true;

  /** `pace` is waited for at each model call. */
  constructor(storage: StorageAdapter | undefined, pace?: () => Promise<unknown>) {
    this.harness = new AgentHarness({
      name: 'worker',
      params: {},
      agentGraph: callModel<ContextData, string, string>({
        id: 'agent',
        model: 'test/model',
      }),
      ...(storage && {
        environment: {
          storage: {
            adapter: this.#mortal(storage),
          },
        },
      }),
      _testCallModel: async ({ items }) => {
        this.calls.push(isAsked(items));
        this.input = JSON.stringify(items);
        this.#asked.resolve();
        await pace?.();
        if (this.#isHeld) {
          await this.#reply.promise;
        }
        return textOnlyResponse('done');
      },
    });
  }

  #mortal(storage: StorageAdapter): StorageAdapter {
    return new Proxy(storage, {
      get: (target, key) =>
        this.isDead ? () => new Promise(() => undefined) : Reflect.get(target, key),
    });
  }

  send(messageId: string, deliveryMode: DeliveryMode = 'next-turn'): Promise<void> {
    return this.harness.execute(messageId, {
      ...THREAD,
      messageId,
      deliveryMode,
    });
  }

  /** Sends `m-1`, and resolves while its turn waits for the model. */
  async running(): Promise<this> {
    await this.send('m-1');
    await this.asked;
    return this;
  }

  /** Has the model reply, or fail this once. */
  reply(error?: Error): void {
    this.#isHeld = false;
    if (error) {
      this.#reply.reject(error);
    }
    this.#reply.resolve();
  }
}

export const tick = (): Promise<void> => sleep(20);
