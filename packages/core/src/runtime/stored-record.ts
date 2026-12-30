/** Changes a stored record by compare-and-set, whichever process it is changed from. */

import type { StorageAdapter, StorageGuard } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import type { z } from 'zod';

/** Tries at a compare-and-set before giving up on a record that keeps changing. */
const MAX_TRIES = 20;

/**
 * What takes the place of a record that is cleared while its execution can still go on. No schema
 * reads it, so it counts as no record at all. It is deleted with the rest of its execution. Each is
 * unlike the others: a process that was slow to write over one finds that there was a record since.
 */
const cleared = (left?: object) => ({
  ...left,
  cleared: true,
  writeId: crypto.randomUUID(),
});

/**
 * Whether the run that writes still has its turn. It is asked after each read, whose record can
 * by then be one of the harness that took the turn over.
 */
export type MayWrite = (found?: Termed) => boolean;

/** A record that says under which lease a run last opened, wrote, created, or compacted it (spec 23 § One writer per turn). */
interface Termed {
  readonly term?: number;
  readonly bornTerm?: number;
  readonly compactedTerm?: number;
}

/** For a run under no lease, which nobody can replace. */
export const always: MayWrite = () => true;

/** Whether nothing is at a key, or what is left of a record that was cleared. */
export function isNoRecord(raw: unknown): boolean {
  return (
    raw === null ||
    raw === undefined ||
    (typeof raw === 'object' && 'cleared' in raw && raw.cleared === true)
  );
}

type IsOurs = (raw: unknown) => boolean | Promise<boolean>;

interface Clearing {
  readonly isOurs: IsOurs;
  /** What is to be known of the record once it is cleared, if anything. */
  readonly leave?: (raw: unknown) => object | undefined;
}

/**
 * Clears the record at `key`, if `isOurs` still says so of what was read there. Storage deletes
 * whatever is at a key, so a process that stalled just before would delete what was written since.
 * With `swap`, the record that was read is replaced instead. Resolves whether it was cleared.
 */
export async function clearStored(
  storage: StorageAdapter,
  key: string,
  ours: IsOurs | Clearing,
): Promise<boolean> {
  const { isOurs, leave } =
    typeof ours === 'function'
      ? {
          isOurs: ours,
          leave: undefined,
        }
      : ours;
  for (let tries = 0; tries < MAX_TRIES; tries += 1) {
    const raw = await storage.get<unknown>(key);
    if (isNoRecord(raw) || !(await isOurs(raw))) {
      return false;
    }
    const left = leave?.(raw);
    if (!storage.swap) {
      await (left ? storage.set(key, cleared(left)) : storage.delete(key));
      return true;
    }
    if (await storage.swap<unknown>(key, raw, cleared(left))) {
      return true;
    }
  }
  throw new Error(`The record '${key}' kept changing.`);
}

/**
 * Clears whatever is at `key`, unless `verify` throws: it is asked after each read, and does so
 * once another harness may have written there. Each write must differ from those before it.
 */
export function clearStoredWhile(
  storage: StorageAdapter,
  key: string,
  {
    verify,
    leave,
  }: Pick<Clearing, 'leave'> & {
    verify: () => Promise<void>;
  },
): Promise<boolean> {
  return clearStored(storage, key, {
    isOurs: async () => {
      await verify();
      return true;
    },
    leave,
  });
}

/** What the record that was cleared left at its key, if anything (`Clearing.leave`). */
function leftBy(raw: unknown): object {
  if (typeof raw !== 'object' || raw === null || !isNoRecord(raw)) {
    return {};
  }
  const {
    cleared: _cleared,
    writeId: _writeId,
    ownerPlace: _ownerPlace,
    ...left
  } = frameworkCast<Record<string, unknown>>(raw);
  return left;
}

/**
 * Replaces the record at `key` with what `next` makes of it, reading it again whenever
 * another process changed it first. `next` may answer `undefined` to leave it. Resolves the
 * record as it then stands. On storage without `swap`, the caller keeps two changes in this
 * process apart. A new record keeps what a cleared one left. `before` runs ahead of each try at a write; should it fail, nothing is written.
 */
export async function changeStored<T>(
  storage: StorageAdapter,
  key: string,
  schema: z.ZodType<T>,
  next: (record: T | undefined) => T | undefined,
  before?: (record: T | undefined, changed: T) => Promise<void>,
  guard?: StorageGuard,
  verify?: (record: T | undefined, changed: T) => Promise<boolean>,
): Promise<T | undefined> {
  for (let tries = 0; tries < MAX_TRIES; tries += 1) {
    const raw = await storage.get<unknown>(key);
    const record = schema.safeParse(raw).data;
    const wanted = next(record);
    if (!wanted) {
      return record;
    }
    const changed = {
      ...leftBy(raw),
      ...wanted,
    };
    if (verify && !(await verify(record, changed))) {
      return record;
    }
    await before?.(record, changed);
    if (guard && storage.swapGuarded) {
      if (
        await storage.swapGuarded({
          key,
          prev: raw,
          next: changed,
          guard,
        })
      ) {
        return changed;
      }
      if (!guard.check(await storage.get<unknown>(guard.key))) {
        return record;
      }
      continue;
    }
    if (guard && !guard.check(await storage.get<unknown>(guard.key))) {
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
