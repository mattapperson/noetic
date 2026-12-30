/**
 * Changes to an open graph (spec 03 § Adding Paths) as decisions about the thread's turn:
 * whose options it goes on with (spec 23 § Which options a turn runs with), and that a change
 * and a message sent with it are each taken once.
 */

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/context';
import type { ExecuteOptions } from '@noetic-tools/types';
import { z } from 'zod';
import { HeldCalls } from '../../src/runtime/held-calls';
import { sleep } from '../_helpers';
import {
  by,
  graphKeys,
  graphOf,
  lacking,
  makeStuck,
  parkedBoard,
  RESTART,
} from './_open-graph-board';
import {
  adding,
  begin,
  dropping,
  mortal,
  openDocument,
  parks,
  reaches,
  statuses,
  swapStorage,
  THREAD,
} from './_open-graph-fixtures';
import { eventually, gate } from './_path-fixtures';

//#region Fixtures

/** What a path that is done left in storage. */
const DoneSchema = z.object({
  state: z.literal('done'),
  isNews: z.boolean().optional(),
});

//#endregion

describe('a turn that a change to its open graph brings back', () => {
  it('has the options that came with the change, or else those of the host', async () => {
    const { log, open } = await parkedBoard();
    const harness = open();
    await harness.execute(adding('k1', begin('p')), by('bob'));
    await reaches(harness, 'p:done');
    await parks(harness);
    await harness.close();
    const next = open();
    await next.execute(adding('k2', begin('q')), THREAD);
    await reaches(next, 'p:done q:done');
    expect(log).toEqual([
      'p:bob',
      'q:host',
    ]);
    await next.close();
  });

  it('has none of those that came with a change whose paths have run already', async () => {
    const { log, slow, open } = await parkedBoard();
    const harness = open();
    await harness.execute(adding('k1', begin('slow')), by('carol'));
    await eventually(() => log.includes('slow:carol'));
    await harness.execute(adding('k2', begin('p')), by('bob'));
    await reaches(harness, 'slow:running p:done');
    slow.open();
    await reaches(harness, 'slow:done p:done');
    await parks(harness);
    await harness.wake({
      ...THREAD,
      options: by('fresh'),
    });
    await parks(harness);
    await harness.execute(adding('k3', begin('q')), THREAD);
    await reaches(harness, 'slow:done p:done q:done');
    expect(log).toEqual([
      'slow:carol',
      'p:carol',
      'q:fresh',
    ]);
    await harness.close();
  });

  it('has none of those that came with a change whose paths ran on another host', async () => {
    const { storage, log, open } = await parkedBoard();
    let isCutOff = true;
    const deciding = open({
      ...storage,
      // It cannot take the lease, so it never resumes the turn.
      swap: async (key, prev, next) =>
        key === 'turn-lease:t' && isCutOff
          ? false
          : ((await storage.swap?.(key, prev, next)) ?? false),
    });
    void deciding.execute(adding('k1', begin('p')), by('bob')).catch(() => undefined);
    await eventually(async () => (await statuses(deciding)) === 'p:pending');
    const other = open();
    await other.wake(THREAD);
    await reaches(other, 'p:done');
    await parks(other);
    await other.close();
    // The next change is made by a process that dies before it brings the turn back.
    const executionId = (await deciding.getStoredThread('t'))?.turn?.executionId;
    assert(executionId);
    await new HeldCalls(storage, Date.now).graphs.apply(executionId, 'tasks', {
      add: {
        key: 'k2',
        hash: 'h',
        nodes: () => [
          begin('q'),
        ],
      },
    });
    isCutOff = false;
    await deciding.wake(THREAD);
    await reaches(deciding, 'p:done q:done');
    expect(log).toEqual([
      'p:host',
      'q:host',
    ]);
    await deciding.close();
  });

  it('has the options of the change sent again, when the first process died with it', async () => {
    const { storage, log, open } = await parkedBoard();
    const life = {
      writes: 0,
      // After the two that try whether storage has a key for it.
      dieAt: 4,
    };
    void open(mortal(storage, life)).execute(adding('k', begin('p')), by('bob'));
    await eventually(() => life.writes >= life.dieAt);
    const next = open();
    expect(await next.execute(adding('k', begin('p')), by('bob'))).toEqual({
      status: 'duplicate',
    });
    await reaches(next, 'p:done');
    expect(log).toEqual([
      'p:bob',
    ]);
    await next.close();
  });

  it.each([
    [
      THREAD,
      THREAD,
      'host',
    ],
    [
      THREAD,
      by('bob'),
      'bob',
    ],
    [
      by('bob'),
      THREAD,
      'host',
    ],
  ])('comes back by one sent again, when its host died as the path ran', async (first, again, who) => {
    const { storage, log, open } = await parkedBoard();
    const life = {
      writes: 0,
      dieAt: Number.POSITIVE_INFINITY,
    };
    void open(mortal(storage, life))
      .execute(adding('k', begin('slow')), first)
      .catch(() => undefined);
    await eventually(() => log.length === 1);
    life.dieAt = 0;
    await storage.delete('turn-lease:t');
    const next = open();
    expect(await next.execute(adding('k', begin('slow')), again)).toEqual({
      status: 'duplicate',
    });
    await eventually(() => log.length === 2);
    expect(log[1]).toBe(`slow:${who}`);
  });

  it('stays at rest when a change is sent again that it came to rest after', async () => {
    const { storage, open } = await parkedBoard();
    const harness = open();
    await harness.execute(adding('k', begin('p')), by('bob'));
    await reaches(harness, 'p:done');
    await parks(harness);
    await harness.waitForIdle();
    const before = await storage.get('session:t');
    expect(await harness.execute(adding('k', begin('p')), by('bob'))).toEqual({
      status: 'duplicate',
    });
    await harness.waitForIdle();
    expect(await storage.get('session:t')).toEqual(before);
    await harness.close();
  });

  it('has nothing to come back for once a path completed itself that was given an output', async () => {
    const { storage, log, slow, open } = await parkedBoard();
    const writes: unknown[] = [];
    const harness = open({
      ...storage,
      swap: (key, prev, next) => {
        if (key.includes(':path:')) {
          writes.push(next);
        }
        return storage.swap?.(key, prev, next) ?? Promise.resolve(false);
      },
      ...(storage.swapGuarded && {
        swapGuarded: (write) => {
          if (write.key.includes(':path:')) {
            writes.push(write.next);
          }
          return storage.swapGuarded?.(write) ?? Promise.resolve(false);
        },
      }),
    });
    await harness.execute(adding('k', begin('slow')), THREAD);
    await eventually(() => log.length === 1);
    // Another process gives it, so the run here does not hear of it at once.
    const executionId = (await harness.getStoredThread('t'))?.turn?.executionId;
    assert(executionId);
    await new HeldCalls(storage, Date.now).resolve(executionId, {
      callId: 'slow',
      resolution: {
        output: 'given',
      },
    });
    writes.length = 0;
    slow.open();
    await reaches(harness, 'slow:done');
    // Were it news still, a turn that parks right then would be resumed for it.
    const completed = writes.find((write) => DoneSchema.safeParse(write).success);
    expect(DoneSchema.parse(completed).isNews).toBeUndefined();
    await parks(harness);
    await harness.waitForIdle();
    const before = await storage.get('session:t');
    await harness.wake();
    await harness.waitForIdle();
    expect(await storage.get('session:t')).toEqual(before);
    await harness.close();
  });

  it('is not brought back again by a change it heard as it ran', async () => {
    const { storage, log, slow, open } = await parkedBoard();
    const harness = open();
    await harness.execute(adding('k1', begin('slow')), THREAD);
    await eventually(() => log.includes('slow:host'));
    await harness.execute(adding('k2', begin('p')), THREAD);
    await reaches(harness, 'slow:running p:done');
    slow.open();
    await parks(harness);
    await harness.waitForIdle();
    // Each run of the thread's turns takes the lease for a term of its own.
    expect(
      await storage.get<{
        term: number;
      }>('session:t'),
    ).toMatchObject({
      term: 2,
    });
    await harness.close();
  });
});

/** Bob adds a path that fails, and one that waits behind it. */
async function heldBoard(options: ExecuteOptions) {
  const all = await parkedBoard();
  const harness = all.open();
  await harness.execute(
    adding(
      'k1',
      begin('bad'),
      begin('q', [
        'bad',
      ]),
    ),
    options,
  );
  await reaches(harness, 'bad:held q:blocked');
  await parks(harness);
  await harness.waitForIdle();
  return {
    ...all,
    harness,
  };
}

describe('a change to an open graph whose turn parked again with a path of it left', () => {
  it('says nothing of how the turn goes on, whether that path can still run or not', async () => {
    const { log, harness } = await heldBoard(by('bob'));
    await harness.execute(adding('k2', begin('p')), THREAD);
    await reaches(harness, 'bad:held q:blocked p:done');
    await parks(harness);
    await harness.execute(
      {
        type: 'noetic:decision',
        callId: 'bad',
        action: 'deny',
      },
      THREAD,
    );
    await reaches(harness, 'bad:failed q:skipped p:done');
    await parks(harness);
    await harness.waitForIdle();
    await harness.wake({
      ...THREAD,
      options: by('fresh'),
    });
    await parks(harness);
    await harness.waitForIdle();
    await harness.execute(adding('k3', begin('r')), THREAD);
    await reaches(harness, 'bad:failed q:skipped p:done r:done');
    expect(log).toEqual([
      'bad:bob',
      'p:host',
      'r:fresh',
    ]);
    await harness.close();
  });

  it('drops no steer that is kept from then on', async () => {
    const { storage, harness } = await heldBoard({
      ...by('bob'),
      keptSteers: 'drop',
    });
    const record = z.looseObject({}).parse(await storage.get('session:t'));
    await storage.set('session:t', {
      ...record,
      // Another host had it.
      steers: [
        {
          id: 'later',
          input: 'later',
          deliveryMode: 'between-rounds',
          enqueuedAt: 1,
        },
      ],
    });
    await harness.wake(THREAD);
    await parks(harness);
    await harness.waitForIdle();
    expect(await storage.get('session:t')).toMatchObject({
      steers: [
        {
          id: 'later',
        },
      ],
    });
    await harness.close();
  });

  it('says nothing either when it is sent again', async () => {
    const { log, open } = await parkedBoard();
    const harness = open();
    await harness.execute(adding('k1', begin('p')), by('bob'));
    await reaches(harness, 'p:done');
    await parks(harness);
    await harness.waitForIdle();
    await harness.execute(adding('k1', begin('p')), by('bob'));
    await harness.execute(adding('k2', begin('q')), THREAD);
    await reaches(harness, 'p:done q:done');
    expect(log).toEqual([
      'p:bob',
      'q:host',
    ]);
    await harness.close();
  });
});

describe('a change to an open graph and a message sent with it', () => {
  it('are taken in order and once, though the process dies at any write of them', async () => {
    let isKilled = true;
    for (let dieAt = 1; isKilled; dieAt += 1) {
      const { storage, log, open } = await parkedBoard();
      const life = {
        writes: 0,
        dieAt,
      };
      const input = [
        adding('k', begin('p')),
        {
          type: 'message' as const,
          id: 'item',
          role: 'user' as const,
          status: 'completed' as const,
          content: [
            {
              type: 'input_text' as const,
              text: 'then this',
            },
          ],
        },
      ];
      const options = {
        ...by('bob'),
        messageId: 'then',
      };
      const doomed = open(mortal(storage, life));
      await Promise.race([
        doomed.execute(input, options),
        sleep(150),
      ]);
      await sleep(30);
      isKilled = life.writes >= dieAt;
      // The dead process holds the lease for a while yet: it is taken off it.
      if (isKilled) {
        await storage.delete('turn-lease:t');
      }
      life.dieAt = Number.POSITIVE_INFINITY;
      const next = isKilled ? open() : doomed;
      await next.execute(input, options);
      await next.wake(THREAD);
      await reaches(next, 'p:done');
      const kept = (
        await storage.get<{
          steers?: Array<{
            id: string;
          }>;
        }>('session:t')
      )?.steers;
      expect(kept?.map(({ id }) => id)).toEqual([
        'then',
      ]);
      // A tool call that was running as the process died runs again, with the same options:
      // the path was added to be run, and that is not done yet.
      expect(new Set(log)).toEqual(
        new Set([
          'p:bob',
        ]),
      );
      expect(log.length).toBeLessThanOrEqual(2);
      await next.close();
    }
  }, 6e4);

  it('leave the turn there, whatever the change was and however the message is sent', async () => {
    const { log, open } = await parkedBoard();
    const harness = open();
    await harness.execute(adding('k', begin('p')), THREAD);
    await reaches(harness, 'p:done');
    await parks(harness);
    const before = (await harness.getStoredThread('t'))?.turn?.executionId;
    await harness.execute(
      [
        {
          type: 'noetic:paths',
          parallel: 'tasks',
          drop: [
            'p',
          ],
        },
        {
          type: 'message',
          id: 'item',
          role: 'user',
          status: 'completed',
          content: [
            {
              type: 'input_text',
              text: 'stop',
            },
          ],
        },
      ],
      {
        ...by('bob'),
        deliveryMode: 'interrupt',
      },
    );
    await harness.waitForIdle();
    expect((await harness.getStoredThread('t'))?.turn?.executionId).toBe(before);
    expect(await harness.execute(adding('k', begin('p')), THREAD)).toEqual({
      status: 'duplicate',
    });
    expect(log).toEqual([
      'p:host',
    ]);
    await harness.close();
  });
});

describe('a turn with an open graph that starts over', () => {
  it('forgets the graph with its paths, so the same addition is made anew', async () => {
    const { storage, log, open } = await parkedBoard();
    const harness = open();
    await harness.execute(adding('k', begin('p')), THREAD);
    await reaches(harness, 'p:done');
    await parks(harness);
    await harness.close();
    await makeStuck(storage);
    const next = open();
    await next.execute(
      {
        type: 'noetic:decision',
        action: 'restart',
      },
      by('bob'),
    );
    await parks(next);
    expect(await statuses(next)).toBe('');
    expect(await next.execute(adding('k', begin('p')), THREAD)).toEqual({
      status: 'applied',
    });
    await reaches(next, 'p:done');
    expect(log).toHaveLength(2);
    await next.close();
  });

  /** Storage as a process sees it that stalls before its first write to a key with `part` in it. */
  function stalling(storage: StorageAdapter, part: string) {
    const [stalled, goOn] = [
      gate(),
      gate(),
    ];
    let isStalled = false;
    const wait = async (key: string): Promise<void> => {
      if (!isStalled && key.includes(part)) {
        isStalled = true;
        stalled.open();
        await goOn.promise;
      }
    };
    const { swap, swapGuarded } = storage;
    const adapter: StorageAdapter = {
      ...storage,
      set: async (key, value) => {
        await wait(key);
        await storage.set(key, value);
      },
      ...(swap && {
        swap: async (key, prev, next) => {
          await wait(key);
          return swap(key, prev, next);
        },
      }),
      ...(swapGuarded && {
        swapGuarded: async (write) => {
          await wait(write.key);
          return swapGuarded(write);
        },
      }),
    };
    return {
      adapter,
      stalled: stalled.promise,
      goOn: goOn.open,
    };
  }

  /** Storage of a host that clears a graph: `meanwhile` runs once it has read what to delete. */
  const listing = (storage: StorageAdapter, meanwhile: () => Promise<void>): StorageAdapter => {
    let isDone = false;
    return {
      ...storage,
      list: async (prefix) => {
        const keys = await storage.list(prefix);
        // Only what clears a graph asks for the marks of the whole execution.
        if (!isDone && prefix.endsWith(':dropped:')) {
          isDone = true;
          await meanwhile();
        }
        return keys;
      },
    };
  };

  // On storage that cannot swap there is one process, where a restart waits for a change underway.
  const cases = [
    {
      kind: 'storage that swaps with a guard',
      make: () => lacking(),
    },
    {
      kind: 'storage that swaps',
      make: () => lacking('swapGuarded'),
    },
  ].flatMap((storage) =>
    [
      {
        part: ':graph:',
        what: 'an addition',
      },
      {
        part: ':addition:',
        what: 'the key of an addition',
      },
    ].map((late) => ({
      ...storage,
      ...late,
    })),
  );

  for (const { kind, make, part, what } of cases) {
    it(`keeps nothing of ${what} that lands as it is cleared, on ${kind}`, async () => {
      const { storage, log, open } = await parkedBoard(make());
      const old = await graphOf(storage);
      await makeStuck(storage);

      const slow = stalling(storage, part);
      const next = open(
        listing(storage, async () => {
          slow.goOn();
          await eventually(async () => (await graphOf(storage))?.revision === 1);
        }),
      );
      const other = open(slow.adapter);
      // The turn was not to start over yet when it was made.
      const adds = other.execute(adding('k', begin('p')), by('bob'));
      await slow.stalled;
      await next.execute(RESTART, by('bob'));
      await adds;
      await eventually(async () => {
        const nonce = (await graphOf(storage))?.nonce;
        return nonce !== undefined && nonce !== old?.nonce;
      });
      expect(await statuses(next)).toBe('');
      expect((await graphKeys(storage)).filter((key) => /:addition:/.test(key))).toEqual([]);

      // The new graph's first change, as the one that was cleared was the old one's.
      await next.execute(adding('k2', begin('q')), by('carol'));
      await reaches(next, 'q:done');
      expect(await next.execute(adding('k', begin('p')), by('dave'))).toEqual({
        status: 'applied',
      });
      await reaches(next, 'q:done p:done');
      expect(log.map((line) => line.split(':')[0])).toEqual([
        'q',
        'p',
      ]);
      expect(await next.execute(adding('k', begin('p')), by('erin'))).toEqual({
        status: 'duplicate',
      });
      await next.close();
      await other.close();
    });
  }

  it('is not told how it goes on by a change that it cleared', async () => {
    const { storage, log, open } = await parkedBoard();
    await makeStuck(storage);
    const slow = stalling(storage, ':addition:');
    const other = open(slow.adapter);
    const adds = other.execute(adding('k', begin('p')), by('bob'));
    await slow.stalled;
    const next = open(
      listing(storage, async () => {
        slow.goOn();
        await eventually(async () => (await graphOf(storage))?.revision === 1);
      }),
    );
    await next.execute(RESTART, by('bob'));
    await adds;
    await Promise.all([
      next.waitForIdle(),
      other.waitForIdle(),
    ]);
    await parks(next);
    await next.execute(
      [
        adding('k2', begin('q')),
        adding('k', begin('p')),
      ],
      by('carol'),
    );
    await reaches(next, 'q:done p:done');
    expect(log.toSorted()).toEqual([
      'p:carol',
      'q:carol',
    ]);
    await next.close();
    await other.close();
  });

  for (const step of [
    ':path:',
    ':addition:',
  ]) {
    const stalledOver = async () => {
      const { storage, log, open } = await parkedBoard();
      await makeStuck(storage);
      const { adapter, stalled, goOn } = stalling(storage, step);
      const slow = open(adapter);
      const adds = slow.execute(adding('k', begin('p')), by('bob'));
      await stalled;
      // It died, for all that anyone knows.
      await storage.delete('turn-lease:t');
      const next = open();
      await next.execute(RESTART, by('bob'));
      await parks(next);
      const settled = async (): Promise<void> => {
        await next.waitForIdle();
        await parks(next);
      };
      await next.execute(adding('k2', begin('q')), by('carol'));
      await reaches(next, 'q:done');
      await settled();
      return {
        log,
        next,
        slow,
        settled,
        goOn: async (): Promise<void> => {
          goOn();
          await adds;
          await slow.waitForIdle();
          await settled();
        },
      };
    };

    it(`goes by its new graph when a process that stalled before its ${step} write goes on`, async () => {
      const { log, next, slow, goOn } = await stalledOver();
      await goOn();
      expect(await statuses(next)).toBe('q:done');
      expect(await next.execute(adding('k', begin('p')), by('dave'))).toEqual({
        status: 'applied',
      });
      await reaches(next, 'q:done p:done');
      expect(log).toEqual([
        'q:carol',
        'p:dave',
      ]);
      await parks(next);
      await next.close();
      await slow.close();
    });

    it(`keeps what was added to its new graph when one that stalled before its ${step} write goes on`, async () => {
      const { log, next, slow, settled, goOn } = await stalledOver();
      await next.execute(adding('k', begin('p')), by('dave'));
      await reaches(next, 'q:done p:done');
      await settled();
      await goOn();
      expect(await statuses(next)).toBe('q:done p:done');
      expect(await next.execute(adding('k', begin('p')), by('erin'))).toEqual({
        status: 'duplicate',
      });
      expect(log).toEqual([
        'q:carol',
        'p:dave',
      ]);
      await next.close();
      await slow.close();
    });
  }

  it('runs no path that a process added to its old graph before it died', async () => {
    const { storage, log, open } = await parkedBoard();
    await makeStuck(storage);
    // It writes the path once the new graph is there, and gets no further than that.
    const dead = stalling(storage, ':addition:');
    const slow = stalling(dead.adapter, ':path:');
    void open(slow.adapter).execute(adding('k', begin('p')), by('bob'));
    await slow.stalled;
    await storage.delete('turn-lease:t');
    const next = open();
    await next.execute(RESTART, by('bob'));
    await parks(next);
    await next.execute(adding('k2', begin('q')), by('carol'));
    await reaches(next, 'q:done');
    await parks(next);
    await next.close();
    slow.goOn();
    await dead.stalled;
    const last = open();
    await last.execute(adding('k3', begin('r')), by('dave'));
    await eventually(() => log.includes('r:dave'));
    await last.waitForIdle();
    await parks(last);
    expect(log).toEqual([
      'q:carol',
      'r:dave',
    ]);
    // Its id and its key are free.
    expect(await last.execute(adding('k', begin('p')), by('erin'))).toEqual({
      status: 'applied',
    });
    await eventually(() => log.includes('p:erin'));
    await last.close();
  });

  for (const { when, isLate } of [
    {
      when: 'as the old graph is cleared',
      isLate: false,
    },
    {
      when: 'once the new graph is there',
      isLate: true,
    },
  ]) {
    it(`runs a path again whose drop lands ${when}`, async () => {
      const { storage, log, open } = await parkedBoard(
        swapStorage(),
        openDocument([
          begin('d'),
        ]),
      );
      await makeStuck(storage);
      const slow = stalling(storage, ':gone:');
      const other = open(slow.adapter);
      const drops = other.execute(dropping('d'), by('bob'));
      await slow.stalled;
      const next = open(
        listing(storage, async () => {
          if (!isLate) {
            slow.goOn();
            await eventually(async () => (await graphOf(storage))?.revision === 1);
          }
        }),
      );
      await next.execute(RESTART, by('carol'));
      await parks(next);
      slow.goOn();
      await drops;
      expect(await statuses(next)).toBe('d:done');
      expect(log).toEqual([
        'd:alice',
        'd:carol',
      ]);
      // Also for a host that takes the turn up later.
      await next.close();
      const last = open();
      await last.execute(adding('k', begin('p')), by('dave'));
      await reaches(last, 'd:done p:done');
      expect(log).toHaveLength(3);
      await last.close();
      await other.close();
    });
  }
});
