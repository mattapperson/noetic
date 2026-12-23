/** Changes a stored record by compare-and-set, whichever process it is changed from. */

import type { StorageAdapter } from '@noetic-tools/context';
import type { z } from 'zod';

/** Tries at a compare-and-set before giving up on a record that keeps changing. */
const MAX_TRIES = 20;

/**
 * Replaces the record at `key` with what `next` makes of it, reading it again whenever
 * another process changed it first. `next` may answer `undefined` to leave it. Resolves the
 * record as it then stands. On storage without `swap`, the caller keeps two changes in this
 * process apart.
 */
export async function changeStored<T>(
  storage: StorageAdapter,
  key: string,
  schema: z.ZodType<T>,
  next: (record: T | undefined) => T | undefined,
): Promise<T | undefined> {
  for (let tries = 0; tries < MAX_TRIES; tries += 1) {
    const raw = await storage.get<unknown>(key);
    const record = schema.safeParse(raw).data;
    const changed = next(record);
    if (!changed) {
      return record;
    }
    if (!storage.swap) {
      await storage.set(key, changed);
      return changed;
    }
    if (await storage.swap(key, raw, changed)) {
      return changed;
    }
  }
  throw new Error(`The record '${key}' kept changing.`);
}
