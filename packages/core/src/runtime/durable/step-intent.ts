import type { StorageAdapter, StorageGuard } from '@noetic-tools/types';
import { isNoeticError } from '@noetic-tools/types';
import type { StepLedger } from './step-ledger';

/** A pending step record. Retain a tombstone so clearing it can use the same CAS as writing it. */
export class StepIntent {
  private raw: unknown = null;
  /** The last write: what was there before, and what was to be there. */
  private last:
    | {
        readonly before: unknown;
        readonly next: object;
      }
    | undefined;
  private readonly storage: StorageAdapter;

  constructor(
    storage: StorageAdapter,
    private readonly key: string,
    private readonly ledger?: StepLedger,
    private readonly guard?: StorageGuard,
  ) {
    this.storage = ledger?.over(storage) ?? storage;
  }

  async read(): Promise<unknown> {
    const raw = await this.storage.get<unknown>(this.key);
    this.raw = raw;
    return isCleared(raw) ? null : raw;
  }

  async write(value: object, retry = false): Promise<void> {
    // Two executors can write the same intent. Give each write its own identity.
    const next = this.storage.swap
      ? {
          ...value,
          writeId: crypto.randomUUID(),
        }
      : value;
    this.last = {
      before: this.raw,
      next,
    };
    if (this.ledger) {
      try {
        await this.ledger.writeIntent(this.storage, this.key, this.raw, next, this.guard);
      } catch (error) {
        if (
          !retry ||
          !('writeId' in next) ||
          !isNoeticError(error) ||
          error.noeticError.kind !== 'ledger_write_failed'
        ) {
          throw error;
        }
        const stored = await this.storage.get<unknown>(this.key);
        // A failed acknowledgement can hide a successful write. Otherwise retry
        // the same CAS, so a newer owner's changes still win.
        if (
          stored &&
          typeof stored === 'object' &&
          Reflect.get(stored, 'writeId') === next.writeId
        ) {
          await this.ledger.verifyHeld();
        } else {
          await this.ledger.writeIntent(this.storage, this.key, this.raw, next, this.guard);
        }
      }
    } else if (this.storage.swap) {
      if (!(await this.storage.swap(this.key, this.raw, next))) {
        throw new Error('The pending record changed.');
      }
    } else {
      await this.storage.set(this.key, next);
    }
    this.raw = next;
  }

  /** What the last write was to say did not come about: what was there before is again. */
  async takeBack(): Promise<void> {
    if (!this.last) {
      return;
    }
    const { before, next } = this.last;
    const raw = await this.storage.get<unknown>(this.key);
    // It can have landed though storage said that it failed. What another executor wrote stays.
    if (
      raw === null ||
      ('writeId' in next && Reflect.get(Object(raw), 'writeId') !== next.writeId)
    ) {
      return;
    }
    this.raw = raw;
    await (before === null || isCleared(before) ? this.clear() : this.write(Object(before)));
  }

  async clear(): Promise<void> {
    if (this.raw === null || isCleared(this.raw)) {
      return;
    }
    if (this.storage.swap) {
      const position =
        typeof this.raw === 'object' && this.raw !== null
          ? Reflect.get(this.raw, 'position')
          : undefined;
      await this.write({
        cleared: true,
        ...(typeof position === 'string' && {
          position,
        }),
      });
    } else {
      await this.ledger?.verifyHeld();
      await this.storage.delete(this.key);
      this.raw = null;
    }
  }
}

function isCleared(value: unknown): boolean {
  return value !== null && typeof value === 'object' && Reflect.get(value, 'cleared') === true;
}
