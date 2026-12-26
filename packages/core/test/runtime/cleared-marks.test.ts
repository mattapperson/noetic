/**
 * A process that is slow to make a record (spec 03 § Adding Paths, Clearing): if another one was
 * made there and cleared since, it makes none.
 */

import { describe, expect, it } from 'bun:test';
import { HeldCalls, heldArgsHash } from '../../src/runtime/held-calls';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import type { PathRecord } from '../../src/runtime/path-records';
import { holding } from '../harness/_holding-storage';

const EXECUTION = 'e';

const PATH: PathRecord = {
  callId: 'g[p]',
  id: 'p',
  graph: 'g',
  parallel: 'g',
  dependsOn: [],
  index: 0,
  nonce: 'n',
  attempt: 1,
  state: 'pending',
};

const QUESTION = {
  callId: 'c',
  name: 'tool',
  args: null,
  argsHash: heldArgsHash('tool', null),
  reason: 'approval' as const,
};

const always = () => true;

interface Kept {
  make(holds: HeldCalls, mayWrite: () => boolean): Promise<unknown>;
  clear(holds: HeldCalls): Promise<unknown>;
  find(holds: HeldCalls): Promise<unknown>;
}

const RECORDS: Record<string, Kept> = {
  'a held call': {
    make: (holds, mayWrite) => holds.open(EXECUTION, QUESTION, mayWrite),
    clear: (holds) => holds.close(EXECUTION, 'c', 'cancelled'),
    find: (holds) => holds.load(EXECUTION, 'c'),
  },
  'the note that a tool began': {
    make: (holds, mayWrite) =>
      holds.arm(
        EXECUTION,
        {
          ...QUESTION,
          tool: QUESTION.name,
        },
        mayWrite,
      ),
    clear: (holds) => holds.disarm(EXECUTION, 'c', always),
    find: async (holds) =>
      (await holds.wasStarted(EXECUTION, 'c', QUESTION.argsHash)) ? 'begun' : undefined,
  },
  'a path': {
    make: (holds, mayWrite) =>
      holds.paths.change(EXECUTION, PATH.callId, () => (mayWrite() ? PATH : undefined)),
    clear: (holds) =>
      holds.dropPaths(
        EXECUTION,
        [
          PATH,
        ],
        always,
      ),
    find: (holds) => holds.paths.load(EXECUTION, PATH.callId),
  },
  'a graph': {
    make: (holds, mayWrite) =>
      holds.graphs.open(
        EXECUTION,
        {
          graph: 'g',
          parallel: 'g',
          next: 0,
        },
        mayWrite,
      ),
    clear: async (holds) =>
      holds.graphs.forget(EXECUTION, await holds.graphs.recordsOf(EXECUTION, always), always),
    find: async (holds) => (await holds.graphs.recordsOf(EXECUTION, always))[0],
  },
};

describe('a process that is slow to make a record', () => {
  it.each(
    Object.keys(RECORDS).flatMap((name) =>
      [
        true,
        false,
      ].map((isClearedBefore) => ({
        name,
        isClearedBefore,
      })),
    ),
  )('leaves $name cleared that another one made and cleared since (marked before: $isClearedBefore)', async ({
    name,
    isClearedBefore,
  }) => {
    const { make, clear, find } = RECORDS[name];
    const storage = createInMemoryStorage({
      swap: true,
    });
    const other = new HeldCalls(storage, Date.now);
    if (isClearedBefore) {
      await make(other, always);
      await clear(other);
    }
    const held = holding(storage, (operation) => operation.name === 'write');
    let isReplaced = false;
    const slow = make(new HeldCalls(held.adapter, Date.now), () => !isReplaced);
    await held.reached;
    isReplaced = true;
    await make(other, always);
    await clear(other);

    held.release();
    await slow.catch(() => undefined);
    expect(await find(other)).toBeUndefined();
  });
});
