/**
 * A host that stalls as it writes a record of an open graph while another one takes the turn over
 * and goes on with the same graph (spec 23 § One writer per turn): the record stays the new host's.
 */

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/context';
import { z } from 'zod';
import { tool } from '../../src/builders/tool-builder';
import { HeldCalls } from '../../src/runtime/held-calls';
import type { PathRecord } from '../../src/runtime/path-records';
import { sleep } from '../_helpers';
import { holding } from '../harness/_holding-storage';
import { graphOf, lacking } from './_open-graph-board';
import {
  adding,
  begin,
  CLOSE,
  host,
  openDocument,
  outside,
  parks,
  reaches,
  statuses,
  THREAD,
} from './_open-graph-fixtures';
import { eventually, gate } from './_path-fixtures';

//#region Fixtures

const STORAGES = [
  {
    kind: 'swapGuarded',
    make: () => lacking(),
  },
  {
    kind: 'swap',
    make: () => lacking('swapGuarded'),
  },
];

const EXECUTION = 'e';
const GRAPH = 'g';
/** The leases of the host that stalls, and of the one that takes over. */
const [OLD_TERM, NEW_TERM] = [
  1,
  2,
];

const START = {
  graph: GRAPH,
  parallel: 'tasks',
  next: 1,
};

const path = (term: number): PathRecord => ({
  callId: 'g[p]',
  id: 'p',
  graph: GRAPH,
  parallel: 'tasks',
  dependsOn: [],
  index: 0,
  nonce: 'n',
  attempt: 1,
  state: 'held',
  term,
});

/** What a run writes of a graph's records, apart from what its paths come to. */
const WORK: Record<
  string,
  (holds: HeldCalls, mayWrite: (found?: { term?: number }) => boolean) => Promise<unknown>
> = {
  'takes up what was decided': (holds, mayWrite) => holds.acknowledge(EXECUTION, mayWrite),
  'opens the graph on another input': (holds, mayWrite) =>
    holds.graphs.open(
      EXECUTION,
      {
        ...START,
        inputHash: 'old',
        next: 2,
        term: OLD_TERM,
      },
      mayWrite,
    ),
  'has acted on what was added': async (holds, mayWrite) => {
    const [graph] = await holds.graphs.recordsOf(EXECUTION, () => true);
    await holds.graphs.acknowledge(EXECUTION, graph, mayWrite);
  },
  'forgets the paths': async (holds, mayWrite) =>
    holds.dropPaths(EXECUTION, await holds.paths.list(EXECUTION), mayWrite),
  'forgets the graph': async (holds, mayWrite) =>
    holds.graphs.forget(EXECUTION, await holds.graphs.recordsOf(EXECUTION, () => true), mayWrite),
};

/** Storage that waits for `act` ahead of its `nth` operation. */
function interrupted(storage: StorageAdapter, nth: number, act: () => Promise<void>) {
  let operations = 0;
  const before = async (): Promise<void> => {
    operations += 1;
    if (operations === nth) {
      await act();
    }
  };
  const adapter: StorageAdapter = {
    ...storage,
    get: async (key) => {
      await before();
      return storage.get(key);
    },
    list: async (prefix) => {
      await before();
      return storage.list(prefix);
    },
    swap: async (key, prev, next) => {
      await before();
      return (await storage.swap?.(key, prev, next)) ?? false;
    },
  };
  return {
    adapter,
    isOver: () => operations < nth,
  };
}

const MadeSchema = z.object({
  graphNonce: z.string(),
});

/** What counts of the graph: its record, those of its paths, and what was added to that record. */
async function contents(storage: StorageAdapter): Promise<Record<string, unknown>> {
  const nonce = (await graphOf(storage))?.nonce;
  const found: Record<string, unknown> = {};
  for (const key of await storage.list('')) {
    const value = await storage.get<unknown>(key);
    if (!key.includes(':addition:') || MadeSchema.safeParse(value).data?.graphNonce === nonce) {
      found[key] = value;
    }
  }
  return found;
}

/** As the old host opened them: a path with an answer, and a graph with an addition. */
async function openedBefore(storage: StorageAdapter): Promise<void> {
  const holds = new HeldCalls(storage, Date.now);
  await holds.graphs.open(EXECUTION, {
    ...START,
    term: OLD_TERM,
  });
  await holds.paths.change(EXECUTION, 'g[p]', () => path(OLD_TERM));
  await holds.resolve(EXECUTION, {
    callId: 'g[p]',
    resolution: {
      action: 'allow',
    },
  });
  await holds.graphs.apply(EXECUTION, 'tasks', {
    add: {
      key: 'k',
      hash: 'h',
      nodes: () => [
        {
          id: 'x',
        },
      ],
    },
  });
}

/** The new host opens the same graph, and the path with it. What it finds is all it changes. */
async function takeOver(storage: StorageAdapter): Promise<void> {
  const holds = new HeldCalls(storage, Date.now);
  await holds.graphs.open(EXECUTION, {
    ...START,
    term: NEW_TERM,
  });
  for (const callId of [
    'g[p]',
    'g[x]',
  ]) {
    await holds.paths.change(EXECUTION, callId, (found) => ({
      ...(found ?? path(NEW_TERM)),
      callId,
      term: NEW_TERM,
    }));
  }
}

const PATHS = [
  begin('p'),
  begin('q', [
    'p',
  ]),
];

/** A host whose paths come to what `run` says, if the graph has them or is given them. */
const hostWith = (
  storage: StorageAdapter,
  run: (name: string) => Promise<string>,
  isAdded = false,
) =>
  host(storage, outside(), {
    document: openDocument(isAdded ? [] : PATHS),
    tools: [
      tool({
        name: 'begin',
        description: 'Starts work.',
        input: z.object({
          name: z.string(),
          after: z.unknown().optional(),
        }),
        output: z.string(),
        execute: ({ name }) => run(name),
      }),
    ],
  });

//#endregion

describe.each(STORAGES)('a host that is replaced (storage: $kind)', ({ make }) => {
  describe.each(Object.keys(WORK))('as it %s', (work) => {
    it.each([
      {
        clock: 'knows it',
        isLate: false,
      },
      {
        clock: 'has a clock that runs behind',
        isLate: true,
      },
    ])('leaves the records to the new host, when it $clock', async ({ isLate }) => {
      for (let nth = 1; ; nth += 1) {
        const storage = make();
        await openedBefore(storage);
        let taken: Record<string, unknown> | undefined;
        const { adapter, isOver } = interrupted(storage, nth, async () => {
          await takeOver(storage);
          taken = await contents(storage);
        });
        await WORK[work](
          new HeldCalls(adapter, Date.now),
          (found) => (isLate || taken === undefined) && (found?.term ?? 0) <= OLD_TERM,
        ).catch(() => undefined);
        if (isOver()) {
          expect(nth).toBeGreaterThan(2);
          return;
        }
        expect({
          nth,
          left: await contents(storage),
        }).toEqual({
          nth,
          left: taken ?? {},
        });
      }
    });
  });

  it.each([
    {
      name: 'read',
      isAdded: false,
    },
    {
      name: 'write',
      isAdded: false,
    },
    {
      name: 'read',
      isAdded: true,
    },
    {
      name: 'write',
      isAdded: true,
    },
  ])('does not hold the path that the new host runs, stalled at the $name (added: $isAdded)', async ({
    name,
    isAdded,
  }) => {
    const storage = make();
    const [begun, finish] = [
      gate(),
      gate(),
    ];
    let hasRun = false;
    const held = holding(
      storage,
      (operation) => hasRun && operation.name === name && operation.key.includes(':path:'),
    );
    const slow = hostWith(
      held.adapter,
      () => {
        hasRun = true;
        return Promise.reject(new Error('bad here'));
      },
      isAdded,
    );
    const next = hostWith(
      storage,
      async (path) => {
        begun.open();
        await finish.promise;
        return path;
      },
      isAdded,
    );
    void slow.execute('go', THREAD).catch(() => undefined);
    if (isAdded) {
      await parks(slow);
      await slow.execute(adding('k', ...PATHS), THREAD);
    }
    await held.reached;
    await storage.delete('turn-lease:t');
    void next
      .wake({
        threadId: 't',
      })
      .catch(() => undefined);
    await begun.promise;

    held.release();
    await sleep(40);
    expect(await statuses(next)).toBe('p:running q:pending');
    expect(await next.pending(THREAD)).toEqual([]);
    // Nobody can deny a failure that is not there, and then see `q` run all the same.
    const { paths = [] } = (await next.getStoredThread('t')) ?? {};
    await expect(
      next.execute(
        {
          type: 'noetic:decision',
          callId: paths[0].callId,
          action: 'deny',
        },
        THREAD,
      ),
    ).rejects.toThrow('the path is running');

    finish.open();
    await reaches(next, 'p:done q:done');
    await next.execute(CLOSE, THREAD);
    await eventually(async () => (await next.getStoredThread('t'))?.turn === undefined);
    await slow.close();
    await next.close();
  });

  it('does not hold the path that the new host has finished', async () => {
    const storage = make();
    let hasFailed = false;
    const held = holding(
      storage,
      ({ name, key }) => hasFailed && name === 'read' && key.includes(':path:'),
    );
    const slow = hostWith(held.adapter, () => {
      hasFailed = true;
      return Promise.reject(new Error('bad here'));
    });
    const next = hostWith(storage, (path) => Promise.resolve(path));
    void slow.execute('go', THREAD).catch(() => undefined);
    await held.reached;
    await storage.delete('turn-lease:t');
    void next
      .wake({
        threadId: 't',
      })
      .catch(() => undefined);
    await reaches(next, 'p:done q:done');

    held.release();
    await sleep(40);
    expect(await statuses(next)).toBe('p:done q:done');
    expect(await next.pending(THREAD)).toEqual([]);
    await slow.close();
    await next.close();
  });

  it('does not hold a path that its record says has ended', async () => {
    const storage = make();
    const [begun, finish] = [
      gate(),
      gate(),
    ];
    const only = hostWith(storage, async (name) => {
      begun.open();
      await finish.promise;
      return name === 'p' ? Promise.reject(new Error('bad')) : name;
    });
    await only.execute('go', THREAD);
    await begun.promise;
    const key = (await storage.list('execution:')).find((at) => /:path:.*\[p\]$/.test(at));
    assert(key);
    // As an earlier release leaves it, which bears no term.
    await storage.set(key, {
      ...(await storage.get<PathRecord>(key)),
      state: 'withdrawn',
    });

    finish.open();
    await sleep(40);
    expect(await statuses(only)).toBe('p:withdrawn q:skipped');
    expect(await only.pending(THREAD)).toEqual([]);
    await only.close();
  });
});
