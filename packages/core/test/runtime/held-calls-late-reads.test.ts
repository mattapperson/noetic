/**
 * A run that lost its lease while it read a held call: the record it gets can be the one of the
 * harness that took the turn over, and it leaves that alone (spec 23 § One writer per turn).
 */

import { describe, expect, it } from 'bun:test';
import type { HeldRecord } from '../../src/runtime/held-calls';
import { HeldCalls, heldArgsHash } from '../../src/runtime/held-calls';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';

//#region Fixtures

const EXECUTION = 'exec';
const PATH = 'graph/path';
const CALL = `${PATH}/call`;
const KEY = `execution:${EXECUTION}:held:${CALL}`;

function question(args: unknown): HeldRecord {
  return {
    callId: CALL,
    name: 'tool',
    args,
    argsHash: heldArgsHash('tool', args),
    reason: 'approval',
    place: CALL,
  };
}

const OLD = question('old');
const NEW = {
  ...question('new'),
  nonce: 'new',
};
const DENIED = {
  ...NEW,
  resolution: {
    action: 'deny',
  },
};

type MayWrite = () => boolean;

const WORK: Record<string, (holds: HeldCalls, mayWrite: MayWrite) => Promise<unknown>> = {
  prior: (holds, mayWrite) => holds.prior(EXECUTION, CALL, mayWrite),
  open: (holds, mayWrite) => holds.open(EXECUTION, OLD, mayWrite),
  rescope: (holds, mayWrite) =>
    holds.rescope(
      EXECUTION,
      CALL,
      {
        id: 'other',
      },
      mayWrite,
    ),
  close: (holds, mayWrite) => holds.close(EXECUTION, CALL, undefined, mayWrite),
  cancel: (holds, mayWrite) => holds.close(EXECUTION, CALL, 'cancelled', mayWrite),
  dropWithin: (holds, mayWrite) => holds.dropWithin(EXECUTION, PATH, mayWrite),
  forgetDenials: (holds, mayWrite) =>
    holds.forgetDenials(
      EXECUTION,
      [
        PATH,
      ],
      mayWrite,
    ),
};

const FOUND: Record<string, unknown> = {
  nothing: undefined,
  'its own question': OLD,
  'its own question, overdue': {
    ...OLD,
    dueAt: 1,
  },
  'its own denial': {
    ...OLD,
    resolution: {
      action: 'deny',
    },
    spent: true,
  },
};

const LEFT: Record<string, unknown> = {
  question: NEW,
  'overdue question': {
    ...NEW,
    dueAt: 1,
  },
  denial: {
    ...DENIED,
    spent: true,
  },
};

const cases = Object.keys(WORK).flatMap((work) =>
  Object.keys(FOUND).flatMap((found) =>
    Object.keys(LEFT).map((left) => ({
      work,
      found,
      left,
    })),
  ),
);

//#endregion

describe('a run that is replaced while it reads a held call', () => {
  it.each(cases)('$work, having found $found, leaves the new $left', async ({
    work,
    found,
    left,
  }) => {
    // Every read in turn comes back only after another harness has stored its own.
    for (let late = 1; ; late += 1) {
      const storage = createInMemoryStorage({
        swap: true,
      });
      if (FOUND[found] !== undefined) {
        await storage.set(KEY, FOUND[found]);
      }
      let reads = 0;
      const holds = new HeldCalls(
        {
          ...storage,
          get: async (key) => {
            reads += key === KEY ? 1 : 0;
            if (key === KEY && reads === late) {
              await storage.set(KEY, LEFT[left]);
            }
            return storage.get(key);
          },
        },
        Date.now,
      );
      await WORK[work](holds, () => reads < late);
      if (reads < late) {
        return;
      }
      expect(await storage.get<unknown>(KEY)).toEqual(LEFT[left]);
    }
  });
});
