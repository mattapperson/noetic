/**
 * A host that stalls right before it clears a record of an open graph (spec 03 § Adding Paths),
 * while another one starts the turn over: what the new graph has at the same place stays.
 */

import { describe, expect, it } from 'bun:test';
import type { StorageAdapter } from '@noetic-tools/context';
import type { AgentHarness } from '../../src/harness/agent-harness';
import type { PathRecord } from '../../src/runtime/path-records';
import { PathRecords } from '../../src/runtime/path-records';
import { sleep } from '../_helpers';
import type { Operation } from '../harness/_holding-storage';
import { holding } from '../harness/_holding-storage';
import { by, graphKeys, lacking, makeStuck, parkedBoard, RESTART } from './_open-graph-board';
import {
  adding,
  begin,
  CLOSE,
  dropping,
  parks,
  reaches,
  refusal,
  statuses,
} from './_open-graph-fixtures';
import { eventually } from './_path-fixtures';

//#region Fixtures

type Part = ':graph:' | ':path:' | ':addition:' | ':dropped:' | ':gone:';

const clears =
  (part: Part) =>
  ({ name, key }: Operation): boolean =>
    (name === 'clear' || name === 'delete') && key.includes(part);

const writes =
  (part: Part) =>
  ({ name, key }: Operation): boolean =>
    name === 'write' && key.includes(part);

/** The result of the graph is on record, and the run begins to look for what to forget of it. */
function looksWhatIsOver() {
  let isRecorded = false;
  return ({ name, key }: Operation): boolean => {
    isRecorded ||= name === 'write' && key.includes(':ledger:');
    return isRecorded && name === 'list' && key.endsWith(':graph:');
  };
}

/** Takes off the records what names the graph they were made to: the previous version had none. */
async function asBefore(storage: StorageAdapter): Promise<void> {
  for (const key of await graphKeys(storage)) {
    const { graphNonce: _graphNonce, ...rest } = (await storage.get<Record<string, unknown>>(
      key,
    )) ?? {
      graphNonce: undefined,
    };
    await storage.set(key, rest);
  }
}

/** The host that has the turn's lease is gone, for all that anyone knows. */
const freeLease = (storage: StorageAdapter): Promise<void> => storage.delete('turn-lease:t');

/** The new graph is as it was made: its path `p` ran once, and what `x` came to counts. */
async function expectNewGraph(harness: AgentHarness, log: string[]): Promise<void> {
  expect(await statuses(harness)).toBe('p:done');
  expect(await refusal(harness, adding('k', begin('p')))).toBe('duplicate');
  expect(await refusal(harness, adding('kx', begin('x')))).toBe('duplicate');
  expect(await refusal(harness, adding('other', begin('p')))).toMatch(/^id_used/);
  expect(await refusal(harness, adding('other', begin('x')))).toMatch(/^id_used: .* was dropped/);
  expect(log.slice(-2)).toEqual([
    'x:dave',
    'p:erin',
  ]);
}

/** Paths and keys as the old graph had them, by others: `x` is dropped again, and `p` stays. */
async function fill(
  harness: AgentHarness,
  who: [
    string,
    string,
  ],
): Promise<void> {
  expect(await harness.execute(adding('kx', begin('x')), by(who[0]))).toEqual({
    status: 'applied',
  });
  // The slow host may have a path there that does not count.
  await eventually(async () => (await statuses(harness)).includes('x:done'));
  await parks(harness);
  expect(await harness.execute(dropping('x'), by(who[0]))).toEqual({
    status: 'applied',
  });
  expect(await harness.execute(adding('k', begin('p')), by(who[1]))).toEqual({
    status: 'applied',
  });
  await reaches(harness, 'p:done');
  await harness.waitForIdle();
  await parks(harness);
}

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

const ENDS = [
  {
    end: 'goes on',
    isDead: false,
  },
  {
    end: 'dies there',
    isDead: true,
  },
];

const RELEASES = [
  {
    of: 'this version',
    isBefore: false,
  },
  {
    of: 'the previous version',
    isBefore: true,
  },
];

async function expectNoKeys(storage: StorageAdapter): Promise<void> {
  expect(
    (await storage.list('')).filter((key) =>
      /:(graph|addition|dropped|gone|path|cleared):/.test(key),
    ),
  ).toEqual([]);
}

/** What the slow host left goes with the turn, at the latest. */
async function expectNothingLeft(harness: AgentHarness, storage: StorageAdapter): Promise<void> {
  await harness.execute(CLOSE, by('frank'));
  await eventually(async () => (await harness.getStoredThread('t'))?.turn === undefined);
  await harness.waitForIdle();
  await expectNoKeys(storage);
}

//#endregion

for (const { kind, make } of STORAGES) {
  for (const { end, isDead } of ENDS) {
    describe(`on storage with ${kind}, a host that stalls before it clears a record and ${end}`, () => {
      for (const { of, isBefore } of RELEASES) {
        it(`as it drops a path leaves the new graph's, with records of ${of}`, async () => {
          const { storage, log, open } = await parkedBoard(make());
          const first = open();
          await fill(first, [
            'alice',
            'bob',
          ]);
          await first.close();
          await makeStuck(storage);
          await (isBefore && asBefore(storage));
          const held = holding(storage, clears(':path:'));
          const slow = open(held.adapter);
          const drops = slow.execute(dropping('p'), by('bob'));
          await held.reached;

          const next = open();
          await next.execute(RESTART, by('carol'));
          await parks(next);
          await fill(next, [
            'dave',
            'erin',
          ]);
          if (!isDead) {
            held.release();
            await drops;
            await slow.waitForIdle();
          }
          await expectNewGraph(next, log);
          expect(log).toHaveLength(4);
          await expectNothingLeft(next, storage);
          await next.close();
        });

        for (const part of [
          ':graph:',
          ':path:',
          ':addition:',
          // An earlier release writes `:dropped:` without `graphNonce`; current release writes `:gone:`.
          ...(isBefore
            ? [
                ':dropped:' as const,
              ]
            : [
                ':gone:' as const,
              ]),
        ] as const) {
          it(`as it starts the turn over leaves the new graph's ${part}, with records of ${of}`, async () => {
            const { storage, log, open } = await parkedBoard(make());
            const first = open();
            await fill(first, [
              'alice',
              'bob',
            ]);
            await first.close();
            await makeStuck(storage);
            if (isBefore) {
              await asBefore(storage);
              // Seed legacy `:dropped:` record as an earlier release wrote it.
              for (const key of (await storage.list('execution:')).filter((k) =>
                k.includes(':gone:'),
              )) {
                const match = /^(execution:[^:]+):gone:[^:]+:(.+)$/.exec(key);
                if (match) {
                  await storage.set(`${match[1]}:dropped:${match[2]}`, {
                    isDone: true,
                  });
                }
              }
            }
            const held = holding(storage, clears(part));
            const slow = open(held.adapter);
            void slow.execute(RESTART, by('bob')).catch(() => undefined);
            await held.reached;

            await freeLease(storage);
            const next = open();
            await next.wake({
              threadId: 't',
            });
            await eventually(async () => (await statuses(next)) === '');
            await parks(next);
            await fill(next, [
              'dave',
              'erin',
            ]);
            if (!isDead) {
              held.release();
              await slow.waitForIdle();
              await sleep(50);
            }
            await expectNewGraph(next, log);
            expect(log).toHaveLength(4);
            await expectNothingLeft(next, storage);
            await next.close();
          });
        }
      }

      for (const { at, picks } of [
        {
          at: 'reads what is over',
          picks: looksWhatIsOver(),
        },
        ...(
          [
            ':graph:',
            ':path:',
            ':addition:',
            ':gone:',
          ] as const
        ).map((part) => ({
          at: `clears ${part}`,
          picks: clears(part),
        })),
      ]) {
        it(`as it ${at}, since its graph ended, leaves the new graph's`, async () => {
          const { storage, log, open } = await parkedBoard(make());
          const first = open();
          await fill(first, [
            'alice',
            'bob',
          ]);
          await first.close();
          const held = holding(storage, picks);
          const slow = open(held.adapter);
          void slow.execute(CLOSE, by('bob')).catch(() => undefined);
          await held.reached;

          await freeLease(storage);
          await makeStuck(storage);
          const next = open();
          await next.execute(RESTART, by('carol'));
          await parks(next);
          await fill(next, [
            'dave',
            'erin',
          ]);
          if (!isDead) {
            held.release();
            await slow.waitForIdle();
            await sleep(50);
          }
          await expectNewGraph(next, log);
          expect(log).toHaveLength(4);
          await expectNothingLeft(next, storage);
          await next.close();
        });
      }

      for (const { what, change, stalls, part } of [
        {
          what: 'the path of an addition',
          change: adding('k', begin('p')),
          stalls: ':path:',
          part: ':path:',
        },
        {
          what: 'the key of an addition',
          change: adding('k', begin('p')),
          stalls: ':path:',
          part: ':addition:',
        },
        {
          what: 'the mark of a drop, by the graph',
          change: dropping('x'),
          stalls: ':gone:',
          part: ':gone:',
        },
      ] as const) {
        it(`takes ${what} back, which it made too late, and leaves the new graph's`, async () => {
          const { storage, log, open } = await parkedBoard(make());
          const first = open();
          await first.execute(adding('kx', begin('x')), by('alice'));
          await reaches(first, 'x:done');
          await parks(first);
          await first.close();
          await makeStuck(storage);
          const back = holding(storage, clears(part));
          const late = holding(back.adapter, writes(stalls));
          const slow = open(late.adapter);
          const changes = slow.execute(change, by('bob'));
          await late.reached;

          // The old graph is gone, and the new one is not there yet, as it looks.
          const opening = holding(storage, writes(':graph:'));
          const next = open(opening.adapter);
          void next.execute(RESTART, by('carol'));
          await opening.reached;
          late.release();
          // This version has nothing to take back of what does not count.
          await Promise.race([
            back.reached,
            sleep(100),
          ]);
          opening.release();
          await parks(next);
          await fill(next, [
            'dave',
            'erin',
          ]);
          if (!isDead) {
            back.release();
            await changes.catch(() => undefined);
            await slow.waitForIdle();
          }
          await expectNewGraph(next, log);
          expect(log).toHaveLength(3);
          await expectNothingLeft(next, storage);
          await next.close();
        });
      }
    });
  }

  for (const { change, stalls } of [
    {
      change: adding('k', begin('p')),
      stalls: ':path:',
    },
    {
      change: adding('k', begin('p')),
      stalls: ':addition:',
    },
    {
      change: dropping('x'),
      stalls: ':gone:',
    },
  ] as const) {
    it(`on storage with ${kind}, a host that stalls before its ${stalls} write leaves nothing once the turn is over`, async () => {
      const { storage, open } = await parkedBoard(make());
      const first = open();
      await first.execute(adding('kx', begin('x')), by('alice'));
      await reaches(first, 'x:done');
      await parks(first);
      await first.close();
      await makeStuck(storage);
      const late = holding(storage, writes(stalls));
      const slow = open(late.adapter);
      const changes = slow.execute(change, by('bob'));
      await late.reached;
      const next = open();
      await next.execute(RESTART, by('carol'));
      await parks(next);
      await expectNothingLeft(next, storage);
      late.release();
      await changes.catch(() => undefined);
      await slow.waitForIdle();
      await expectNoKeys(storage);
      await next.close();
    });
  }
}

it('deletes what a slow host wrote as the graphs of a turn that is over were deleted', async () => {
  const { storage, open } = await parkedBoard();
  await makeStuck(storage);
  const late = holding(storage, writes(':addition:'));
  const slow = open(late.adapter);
  const changes = slow.execute(adding('k', begin('p')), by('bob'));
  await late.reached;
  const ending = holding(storage, ({ name, key }) => name === 'delete' && key.includes(':graph:'));
  const next = open(ending.adapter);
  await next.execute(RESTART, by('carol'));
  await parks(next);
  await next.execute(CLOSE, by('frank'));
  await ending.reached;
  late.release();
  await changes.catch(() => undefined);
  await slow.waitForIdle();
  ending.release();
  await next.waitForIdle();
  await expectNoKeys(storage);
  await next.close();
});

it.each([
  {
    left: 'nothing',
    mark: undefined,
  },
  {
    left: 'the mark of an earlier beta',
    mark: {
      cleared: true,
    },
  },
])('leaves nothing that an earlier release takes for a dropped path, where there was $left', async ({
  mark,
}) => {
  const { storage, open } = await parkedBoard();
  const first = open();
  await fill(first, [
    'alice',
    'bob',
  ]);
  await first.close();
  const isDropped = (key: string): boolean => key.includes(':dropped:');
  const [gone] = (await storage.list('execution:')).filter((key) => key.includes(':gone:'));
  const match = /^(execution:[^:]+):gone:[^:]+:(.+)$/.exec(gone ?? '');
  const dropped = `${match?.[1]}:dropped:${match?.[2]}`;
  // Seed legacy `:dropped:` record as an earlier release wrote it.
  await storage.set(dropped, {
    isDone: true,
  });
  expect(dropped).toEndWith('[x]');
  if (mark) {
    await storage.set(dropped.replace('[x]', '[y]'), mark);
  }
  await makeStuck(storage);
  const next = open();
  await next.execute(RESTART, by('carol'));
  await parks(next);
  expect((await storage.list('execution:')).filter(isDropped)).toEqual([]);
  await next.close();
});

it('leaves a path alone that took the place of the one to drop', async () => {
  const storage = lacking();
  const paths = new PathRecords(storage, async () => undefined);
  const old: PathRecord = {
    callId: 'g[p]',
    id: 'p',
    graph: 'g',
    parallel: 'g',
    dependsOn: [],
    index: 0,
    nonce: 'old',
    attempt: 0,
    state: 'pending',
  };
  const made: PathRecord = {
    ...old,
    nonce: 'new',
  };
  await paths.change('e', old.callId, () => made);
  await paths.drop(
    'e',
    [
      old,
    ],
    () => true,
  );
  expect(await paths.load('e', old.callId)).toEqual(made);
  await paths.drop(
    'e',
    [
      made,
    ],
    () => true,
  );
  expect(await paths.load('e', old.callId)).toBeUndefined();
});
