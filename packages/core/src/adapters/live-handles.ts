/**
 * The running handles a `SubprocessAdapter` holds, each paired with the
 * promise its `spawn()` caller waits on. A handle leaves the table the moment
 * it settles, so callers hear about a finished child at once (no polling) and
 * the adapter keeps nothing once the result is delivered.
 */

import type {
  LiveHandles,
  SubprocessControls,
  SubprocessEvent,
  SubprocessHandle,
} from '@noetic-tools/types';

//#region Types and snapshot helper

/** @public */
export type { LiveHandles } from '@noetic-tools/types';

interface Entry extends SubprocessControls {
  pending?: Promise<boolean>;
  handle: SubprocessHandle;
  resolve(handle: SubprocessHandle): void;
}

function snapshot(handle: SubprocessHandle, controls?: SubprocessControls): SubprocessHandle {
  if (!controls && !handle.capabilities) {
    return handle;
  }
  return {
    ...handle,
    capabilities: {
      stop: !!controls?.stop,
      attach: !!controls?.terminalId,
    },
  };
}

//#endregion

//#region Public API

/** @public Creates an empty `LiveHandles` table for a `SubprocessAdapter`. */
export function createLiveHandles(): LiveHandles {
  const entries = new Map<string, Entry>();
  const listeners = new Set<(event: SubprocessEvent) => void>();
  function emit(event: SubprocessEvent): void {
    for (const listener of [
      ...listeners,
    ]) {
      try {
        listener(event);
      } catch {}
    }
  }
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    output(handleId, data) {
      const entry = entries.get(handleId);
      if (entry && data) {
        emit({
          type: 'output',
          handle: entry.handle,
          data,
        });
      }
    },
    attach: (handleId) => entries.get(handleId)?.terminalId,
    async stop(handleId) {
      const entry = entries.get(handleId);
      if (!entry?.stop) {
        return false;
      }
      entry.pending ??= Promise.resolve()
        .then(async () => {
          if (entries.get(handleId) !== entry || !entry.stop) {
            return false;
          }
          await entry.stop();
          return true;
        })
        .finally(() => {
          entry.pending = undefined;
        });
      return entry.pending;
    },
    add(initial, controls) {
      if (entries.has(initial.id)) {
        throw new Error(`Duplicate live subprocess: ${initial.id}`);
      }
      const handle = snapshot(initial, controls);
      const settled = new Promise<SubprocessHandle>((resolve) => {
        entries.set(handle.id, {
          stop: controls?.stop,
          terminalId: controls?.terminalId,
          handle,
          resolve,
        });
      });
      emit({
        type: 'started',
        handle,
      });
      return {
        handle,
        settled,
      };
    },
    get(handleId) {
      return entries.get(handleId)?.handle;
    },
    update(handle, controls) {
      const entry = entries.get(handle.id);
      if (entry) {
        if (controls) {
          entry.stop = controls.stop;
        }
        entry.handle = snapshot(handle, controls || entry.handle.capabilities ? entry : undefined);
        emit({
          type: 'updated',
          handle: entry.handle,
        });
      }
    },
    settle(handle) {
      const entry = entries.get(handle.id);
      if (!entry) {
        return false;
      }
      entries.delete(handle.id);
      const final = snapshot(handle, entry.handle.capabilities ? {} : undefined);
      entry.resolve(final);
      emit({
        type: 'settled',
        handle: final,
      });
      return true;
    },
    *values() {
      for (const entry of entries.values()) {
        yield entry.handle;
      }
    },
  };
}

//#endregion
