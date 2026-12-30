import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { StorageAdapter } from '@noetic-tools/core';

// Private replica of core's internal `frameworkCast` — kept local here
// so the unsafe escape hatch does not become part of `@noetic-tools/core`'s
// public API surface. This is NOT a "safer" pattern than exporting
// `frameworkCast`; it is the same identity coercion, just scoped to
// this file. `JSON.parse` returns `unknown` and the `StorageAdapter`
// contract hands the responsibility for `<T>` back to the caller —
// there is no schema at this boundary to validate against.
function typedCast<T>(value: unknown): T {
  // @ts-expect-error — identity coercion at the JSON.parse boundary
  return value;
}

//#region Key <-> path mapping

/**
 * Map arbitrary storage keys to filesystem-safe path fragments. Colons,
 * slashes, and other special chars are encoded so keys containing
 * `execution:<uuid>:frontier` round-trip to a single filename and back
 * without collisions.
 *
 * @internal
 */
const ENCODED_SEP = '__';

function encodeKey(key: string): string {
  // URI-encode to escape non-filesystem-safe chars, then replace "%" with
  // double-underscore so a decoded path still survives OS path delimiters.
  return encodeURIComponent(key).replace(/%/g, ENCODED_SEP);
}

function decodeKey(encoded: string): string {
  return decodeURIComponent(encoded.replaceAll(ENCODED_SEP, '%'));
}

function keyToPath(root: string, key: string): string {
  return path.join(root, `${encodeKey(key)}.json`);
}

function pathToKey(file: string): string | null {
  if (!file.endsWith('.json')) {
    return null;
  }
  const base = file.slice(0, -'.json'.length);
  try {
    return decodeKey(base);
  } catch {
    return null;
  }
}

//#endregion

//#region Stored entries

/** The value stored under `key`, or null when there is none or it cannot be read. */
function readEntry<T>(root: string, key: string): T | null {
  const file = keyToPath(root, key);
  if (!existsSync(file)) {
    return null;
  }
  try {
    const raw = readFileSync(file, 'utf8');
    if (raw.length === 0) {
      return null;
    }
    const parsed = JSON.parse(raw);
    return typedCast<T>(parsed);
  } catch {
    return null;
  }
}

/**
 * Write via a .tmp sibling then rename — reduces the "half-written file found
 * on restart" window to the rename itself. On crash mid-write the main file
 * either still holds the previous value, or the rename completed.
 */
function writeEntry(file: string, encoded: string): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, encoded);
  // `renameSync` is the atomic step on POSIX filesystems.
  renameSync(tmp, file);
}

/** Whether a file's text holds `prev`; an empty or missing file holds null. */
function storedMatches(stored: string, prev: unknown): boolean {
  if (prev === null) {
    return stored.length === 0;
  }
  if (stored.length === 0) {
    return false;
  }
  let parsedStored: unknown;
  try {
    parsedStored = JSON.parse(stored);
  } catch {
    return false;
  }
  const encodedPrev = JSON.stringify(prev);
  if (encodedPrev === undefined) {
    return false;
  }
  return jsonValuesEqual(parsedStored, JSON.parse(encodedPrev));
}

function jsonValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
    return false;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return jsonArraysEqual(a, b);
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return false;
  }
  return jsonObjectsEqual(
    typedCast<Record<string, unknown>>(a),
    typedCast<Record<string, unknown>>(b),
  );
}

function jsonArraysEqual(a: ReadonlyArray<unknown>, b: ReadonlyArray<unknown>): boolean {
  return a.length === b.length && a.every((value, i) => jsonValuesEqual(value, b[i]));
}

function jsonObjectsEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && jsonValuesEqual(a[key], b[key]))
  );
}

//#endregion

//#region Factory

/** @public Options for `createFileStorage`. */
export interface CreateFileStorageOptions {
  /**
   * Absolute path to the root directory under which storage entries are
   * written. The directory is created on first use (including any missing
   * parent components). Defaults to `~/.noetic/checkpoints` when omitted.
   */
  root?: string;
  /**
   * Pretty-print JSON with 2-space indentation and a trailing newline so stored
   * cassette files produce clean, line-by-line git diffs. Applied consistently
   * to both `set` and `swap`. Default `false`.
   */
  pretty?: boolean;
}

function defaultRoot(): string {
  const home = process.env.HOME ?? process.env.USERPROFILE ?? '.';
  return path.join(home, '.noetic', 'checkpoints');
}

/**
 * A lock older than this was left by a process that died holding it. A lock is
 * held for one small read and write, with nothing awaited in between.
 */
const STALE_LOCK_MS = 5e3;
/**
 * How long `swap` waits for another process's lock before giving up. Longer than
 * `STALE_LOCK_MS`, so a lock a dead process left is outwaited, not an error.
 */
const LOCK_WAIT_MS = STALE_LOCK_MS + 1e3;
const LOCK_POLL_MS = 2;

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Hold `lockDir` while `run` executes. `mkdir` is the atomic step: of two
 * processes creating the same directory, one gets `EEXIST`. Waiting for the lock
 * does not block the process; `run` may be synchronous or async (e.g., nested lock
 * acquisition for guarded `deleteIf`).
 */
async function withLock<T>(lockDir: string, run: () => T | Promise<T>): Promise<T> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      mkdirSync(lockDir);
      break;
    } catch (err) {
      if (!isExists(err)) {
        throw err;
      }
      if (isStale(lockDir)) {
        breakStaleLock(lockDir);
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`createFileStorage: timed out waiting for the lock "${lockDir}".`);
      }
      await pause(LOCK_POLL_MS);
    }
  }
  try {
    return await run();
  } finally {
    tryRemoveLock(lockDir);
  }
}

/**
 * Remove a lock a dead process left. One process at a time, and it looks again
 * once it is the one: two that both saw the lock stale would otherwise each remove
 * it, the second removing the lock the first had just taken for itself.
 */
function breakStaleLock(lockDir: string): void {
  const breaker = `${lockDir}.break`;
  try {
    mkdirSync(breaker);
  } catch (err) {
    if (!isExists(err)) {
      throw err;
    }
    // Another process is breaking it, or died doing so.
    if (isStale(breaker)) {
      tryRemoveLock(breaker);
    }
    return;
  }
  try {
    if (isStale(lockDir)) {
      tryRemoveLock(lockDir);
    }
  } finally {
    tryRemoveLock(breaker);
  }
}

function isExists(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'EEXIST';
}

function isStale(lockDir: string): boolean {
  try {
    return Date.now() - statSync(lockDir).mtimeMs > STALE_LOCK_MS;
  } catch {
    // Released between the failed mkdir and here.
    return false;
  }
}

function tryRemoveLock(lockDir: string): void {
  try {
    rmdirSync(lockDir);
  } catch {
    // Already gone.
  }
}

function ensureDir(dir: string): void {
  if (!existsSync(dir)) {
    mkdirSync(dir, {
      recursive: true,
    });
  }
}

async function deleteEntryIf(
  root: string,
  { key, prev, guard }: Parameters<NonNullable<StorageAdapter['deleteIf']>>[0],
): Promise<boolean> {
  ensureDir(root);
  const file = keyToPath(root, key);
  const run = (): boolean => {
    if (!existsSync(file) || !storedMatches(readFileSync(file, 'utf8'), prev)) {
      return false;
    }
    if (guard && !guard.check(readEntry(root, guard.key))) {
      return false;
    }
    try {
      unlinkSync(file);
    } catch {
      return false;
    }
    return true;
  };
  if (!guard || guard.key === key) {
    return withLock(`${file}.lock`, run);
  }
  const guardFile = keyToPath(root, guard.key);
  const [first, second] =
    file < guardFile
      ? [
          file,
          guardFile,
        ]
      : [
          guardFile,
          file,
        ];
  return withLock(`${first}.lock`, () => withLock(`${second}.lock`, run));
}

/**
 * @public
 * Create a file-backed `StorageAdapter` that writes each key to a JSON
 * file under the configured root directory. Designed to be the default
 * production-mode backing for checkpoint storage — the implementation is
 * synchronous under the hood to minimise partial-write risk on crash,
 * matching the expectation that checkpoint writes are small (kilobytes)
 * and infrequent relative to step execution.
 *
 * Not optimised for high-throughput workloads. If checkpoint volume
 * becomes a bottleneck, swap for a database-backed adapter.
 */
export function createFileStorage(options: CreateFileStorageOptions = {}): StorageAdapter {
  const root = options.root ?? defaultRoot();
  const pretty = options.pretty ?? false;
  ensureDir(root);

  function encode(value: unknown): string {
    return pretty ? `${JSON.stringify(value, null, 2)}\n` : JSON.stringify(value);
  }

  return {
    async get<T>(key: string): Promise<T | null> {
      return readEntry<T>(root, key);
    },
    // Compare-and-set under a per-key lock directory, so two processes sharing
    // `root` cannot both win. Values compare structurally after JSON parsing,
    // so formatting changes (pretty vs compact, CRLF, key order) do not cause
    // spurious mismatches.
    async swap<T>(key: string, prev: T | null, next: T): Promise<boolean> {
      ensureDir(root);
      const file = keyToPath(root, key);
      return withLock(`${file}.lock`, () => {
        const stored = existsSync(file) ? readFileSync(file, 'utf8') : '';
        if (!storedMatches(stored, prev)) {
          return false;
        }
        writeEntry(file, encode(next));
        return true;
      });
    },
    deleteIf(options): Promise<boolean> {
      return deleteEntryIf(root, options);
    },
    async set<T>(key: string, value: T): Promise<void> {
      ensureDir(root);
      const file = keyToPath(root, key);
      writeEntry(file, encode(value));
    },
    async delete(key: string): Promise<void> {
      const file = keyToPath(root, key);
      if (!existsSync(file)) {
        return;
      }
      try {
        unlinkSync(file);
      } catch {
        // Best-effort delete.
      }
    },
    async list(prefix: string): Promise<string[]> {
      if (!existsSync(root)) {
        return [];
      }
      const files = readdirSync(root);
      const out: string[] = [];
      for (const file of files) {
        const key = pathToKey(file);
        if (key?.startsWith(prefix)) {
          out.push(key);
        }
      }
      return out;
    },
    async getMany<T>(keys: string[]): Promise<Map<string, T>> {
      // Local disk has no per-key round trip to save, but implementing this keeps
      // callers on one code path and skips the promise-per-key the fallback builds.
      const found = new Map<string, T>();
      for (const key of keys) {
        const value = readEntry<T>(root, key);
        if (value === null) {
          continue;
        }
        found.set(key, value);
      }
      return found;
    },
  };
}

//#endregion
