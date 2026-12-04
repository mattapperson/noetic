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
 * does not block the process; `run` itself is synchronous.
 */
async function withLock<T>(lockDir: string, run: () => T): Promise<T> {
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
    return run();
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

  function readKey<T>(key: string): T | null {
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
    } catch (err) {
      console.warn(`createFileStorage: failed to read "${key}":`, err);
      return null;
    }
  }

  function writeKey(file: string, encoded: string): void {
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, encoded);
    renameSync(tmp, file);
  }

  function jsonValuesEqual(a: unknown, b: unknown): boolean {
    if (Object.is(a, b)) {
      return true;
    }
    if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
      return false;
    }
    if (Array.isArray(a)) {
      if (!Array.isArray(b) || a.length !== b.length) {
        return false;
      }
      for (let i = 0; i < a.length; i++) {
        if (!jsonValuesEqual(a[i], b[i])) {
          return false;
        }
      }
      return true;
    }
    if (Array.isArray(b)) {
      return false;
    }
    const aRec = typedCast<Record<string, unknown>>(a);
    const bRec = typedCast<Record<string, unknown>>(b);
    const aKeys = Object.keys(aRec);
    const bKeys = Object.keys(bRec);
    if (aKeys.length !== bKeys.length) {
      return false;
    }
    for (const key of aKeys) {
      if (!Object.hasOwn(bRec, key) || !jsonValuesEqual(aRec[key], bRec[key])) {
        return false;
      }
    }
    return true;
  }

  return {
    async get<T>(key: string): Promise<T | null> {
      return readKey<T>(key);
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
        if (prev === null) {
          if (stored.length !== 0) {
            return false;
          }
        } else {
          if (stored.length === 0) {
            return false;
          }
          let parsedStored: unknown;
          try {
            parsedStored = JSON.parse(stored);
          } catch {
            return false;
          }
          if (!jsonValuesEqual(parsedStored, JSON.parse(JSON.stringify(prev)))) {
            return false;
          }
        }
        writeKey(file, encode(next));
        return true;
      });
    },
    async set<T>(key: string, value: T): Promise<void> {
      ensureDir(root);
      const file = keyToPath(root, key);
      const tmp = `${file}.tmp`;
      // Write via a .tmp sibling then rename — reduces the "half-written
      // file found on restart" window to the rename itself. On crash mid-
      // write the main file either still holds the previous value, or the
      // rename completed.
      writeFileSync(tmp, encode(value));
      // `renameSync` is the atomic step on POSIX filesystems.
      renameSync(tmp, file);
    },
    async delete(key: string): Promise<void> {
      const file = keyToPath(root, key);
      if (!existsSync(file)) {
        return;
      }
      try {
        unlinkSync(file);
      } catch (err) {
        console.warn(`createFileStorage: failed to delete "${key}":`, err);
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
        const value = readKey<T>(key);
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
