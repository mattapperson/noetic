// One message is sent to one Worker over and over, among aborts and interrupts, at moments picked
// at random. The last time comes after the thread gave it up, so it is to be answered once
// (specs/23a-step-level-resume § New or a copy). `SAME_HOST_RUNS` and `SAME_HOST_FROM` pick others.

import { expect, it } from 'bun:test';
import type { DeliveryMode } from '@noetic-tools/types';
import { sleep } from '../_helpers';
import { RecordSchema, SESSION_KEY } from './_stored-thread';
import type { Storage } from './_worker';
import { gated, STORAGES, storageOf, THREAD, Worker } from './_worker';

const RUNS = Number(process.env.SAME_HOST_RUNS ?? 300);
const FROM = Number(process.env.SAME_HOST_FROM ?? 1);
const AT_ONCE = 100;
const MODES = [
  'next-turn',
  'next-item',
  'between-rounds',
  'interrupt',
] as const satisfies ReadonlyArray<DeliveryMode>;
/** How the thread has `m-1` at first. */
const STARTS = [
  'none',
  'running',
  'cut',
  'failed',
  'parked',
] as const;
const RESTS = {
  cut: {},
  failed: {
    stopped: {
      at: 1,
      reason: 'the model is down',
    },
  },
  parked: {
    parked: {},
  },
};

/** Whole numbers below a limit, the same ones for a seed (mulberry32, https://gist.github.com/tommyettinger/46a874533244883189143505d203312c). */
function picker(seed: number): (limit: number) => number {
  let state = seed >>> 0;
  return (limit) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32) * limit);
  };
}

/** Plays one run. Resolves what went wrong, with all that was done. */
async function play(seed: number, kind: Storage): Promise<string | undefined> {
  const pick = picker(seed);
  const disk = storageOf(kind);
  const worker = new Worker(disk && gated(disk, () => sleep(pick(4))), () => sleep(pick(25)));
  worker.reply();
  const start = STARTS[pick(disk ? STARTS.length : 2)] ?? 'none';
  if (start === 'running') {
    await worker.running();
  } else if (start !== 'none') {
    await disk?.set(SESSION_KEY, {
      items: [],
      turn: {
        executionId: 'run-1',
        messageIds: 'm-1'.split(' '),
        ...RESTS[start],
      },
    });
  }
  const log: string[] = [
    start,
  ];
  const calls: Promise<unknown>[] = [];
  const again = (): void => {
    const mode = MODES[pick(MODES.length)] ?? 'next-turn';
    log.push(`m-1 ${mode}`);
    calls.push(worker.send('m-1', mode));
  };
  const giveUp = (): void => {
    if (pick(2) === 0) {
      log.push('abort');
      calls.push(worker.harness.abort(THREAD));
      return;
    }
    const id = `m-${log.length + 1}`;
    log.push(`${id} interrupt`);
    calls.push(worker.send(id, 'interrupt'));
  };
  const pause = async (): Promise<void> => {
    if (pick(2) === 0) {
      const ms = pick(30);
      log.push(`${ms} ms`);
      await sleep(ms);
    }
  };
  for (let left = pick(5); left > 0; left -= 1) {
    (pick(5) < 3 ? giveUp : again)();
    await pause();
  }
  giveUp();
  await pause();
  again();
  const told = `#${seed}: ${log.join(', ')}`;
  const refused = (await Promise.allSettled(calls)).find(({ status }) => status === 'rejected');
  if (refused?.status === 'rejected') {
    return `${told}: ${String(refused.reason)}`;
  }
  await worker.harness.waitForIdle();
  if (!disk) {
    return worker.input.includes('"m-1"') ? undefined : `${told}: not run`;
  }
  const { done = [] } = RecordSchema.parse(await disk.get(SESSION_KEY));
  // One turn can have two copies of it, too.
  const answers = done
    .flatMap(({ messageIds, steers = [] }) => [
      ...messageIds,
      ...steers,
    ])
    .filter((id) => id === 'm-1').length;
  return answers === 1 ? undefined : `${told}: answered ${answers} times`;
}

it.each([
  ...STORAGES,
])('%s: a message sent after it was given up is answered once', async (kind) => {
  const wrong: string[] = [];
  for (let from = FROM; from < FROM + RUNS; from += AT_ONCE) {
    const seeds = Array.from(
      {
        length: Math.min(AT_ONCE, FROM + RUNS - from),
      },
      (_, at) => from + at,
    );
    const played = await Promise.all(seeds.map((seed) => play(seed, kind)));
    wrong.push(...played.filter((line) => line !== undefined));
  }
  expect(wrong).toEqual([]);
}, 6e5);

it.each(
  STORAGES.filter((kind) => kind !== 'none'),
)('%s: one sent after an abort of the start that an interrupt was ending is answered once', async (kind) => {
  const answersAfter = async (gap: number): Promise<number> => {
    const disk = storageOf(kind);
    const worker = new Worker(disk && gated(disk, () => sleep(Math.random() * 4)));
    worker.reply();
    const sent = [
      worker.send('m-1', 'next-turn'),
      worker.send('stop', 'interrupt'),
    ];
    await sleep(gap);
    sent.push(worker.send('m-1', 'next-turn'));
    await sleep(1);
    sent.push(
      worker.harness.abort(THREAD).then(() => undefined),
      worker.send('m-1', 'next-turn'),
    );
    await Promise.all(sent);
    await worker.harness.waitForIdle();
    const { done = [] } = RecordSchema.parse(await disk?.get(SESSION_KEY));
    return done.filter(({ messageIds }) => messageIds.includes('m-1')).length;
  };
  const answers = await Promise.all(
    Array.from(
      {
        length: 200,
      },
      (_, at) => answersAfter(at % 40),
    ),
  );
  expect(answers).toEqual(answers.map(() => 1));
}, 6e4);

it('guarded: an abort of a turn that has not begun yet does not fail for the one before', async () => {
  // The second abort comes before the turn of the last interrupt had begun on record.
  const played = await Promise.all(
    Array.from(
      {
        length: 100,
      },
      () => play(240, 'guarded'),
    ),
  );
  expect(played.filter((line) => line !== undefined)).toEqual([]);
}, 6e4);
