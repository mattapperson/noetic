// A message sent before an `interrupt` and again after it. With a failed turn of it between, or an
// abort, it is new then, so it runs exactly once more (specs/23a-step-level-resume § New or a copy).

import { describe, expect, it } from 'bun:test';
import type { DeliveryMode } from '@noetic-tools/types';
import { told } from '../_helpers';
import { gated, STORAGES, storageOf, THREAD, tick, Worker } from './_worker';

//#region Helpers

const STEERS = [
  'between-rounds',
  'next-item',
] as const satisfies ReadonlyArray<DeliveryMode>;

/** The messages the model was last asked with, in order. */
const asked = ({ input }: Worker): string[] => input.match(/(?<=")m-\d(?=")/g) ?? [];

async function statuses({ harness }: Worker): Promise<Record<string, string>> {
  const { messages = [] } = (await harness.getStoredThread('t')) ?? {};
  return Object.fromEntries(
    messages.map(({ id, status }) => [
      id,
      status,
    ]),
  );
}

/** What was dropped on `worker`, and the turns that were aborted there. */
async function collectDrops({ harness }: Worker, drops: string[]): Promise<void> {
  for await (const { type } of harness.getFullStream(THREAD)) {
    if (type.endsWith('dropped') || type.endsWith('turn_aborted')) {
      drops.push(type);
    }
  }
}

const timesIn = ({ input }: Worker, id: string): number => input.split(`"${id}"`).length - 1;

/** Both messages answered, one model call on each host, and each message once in the conversation. */
const ONCE_EACH = 'answered,answered,1,1,1,1';
/** The same, but `m-2` was sent again once its turn was given up, and so runs here as well. */
const ONCE_MORE = 'answered,answered,1,1,1,2';

/**
 * Another host runs the interrupt `m-2`. A turn of `m-1` opens here, and `m-2` comes here again at
 * the storage operation `at` of that. Resolves what became of them: nothing when it never came.
 */
async function copyAt(
  kind: 'swap' | 'guarded',
  mode: DeliveryMode,
  at: number,
): Promise<string | undefined> {
  const disk = storageOf(kind);
  const other = new Worker(disk);
  await other.send('m-2', 'interrupt');
  await other.asked;
  let count = 0;
  const calls: Promise<void>[] = [];
  const drops: string[] = [];
  const here: Worker = new Worker(
    gated(disk, async () => {
      await Bun.sleep(0);
      count += 1;
      if (count === at) {
        calls.push(here.send('m-2', 'interrupt'));
      }
    }),
  );
  here.reply();
  void collectDrops(here, drops);
  await here.send('m-1', mode);
  // The other host has the thread till now, so the first operations find its turn running.
  await tick();
  other.reply();
  await other.harness.waitForIdle();
  await here.harness.waitForIdle();
  const isSent = calls.length > 0;
  await Promise.all(calls);
  await here.harness.waitForIdle();
  const { 'm-1': first, 'm-2': second } = await statuses(here);
  await here.harness.close();
  return isSent
    ? [
        first,
        second,
        other.calls.length,
        here.calls.length,
        timesIn(here, 'm-1'),
        timesIn(here, 'm-2'),
        ...drops,
      ].join()
    : undefined;
}

//#endregion

describe.each([
  ...STORAGES,
])('a steer sent before an interrupt and again after it, on one host (%s)', (kind) => {
  for (const mode of STEERS) {
    for (const when of [
      'at once',
      'later',
    ] as const) {
      it(`runs once more when its turn failed between, ${mode}, ${when}`, async () => {
        const worker = new Worker(storageOf(kind));
        const { harness } = worker;
        await worker.send('m-1', mode);
        await worker.asked;
        await tick();
        const first = told(harness.getAgentResponse(THREAD));
        worker.reply(new Error('the model is down'));
        await harness.waitForIdle();
        expect(await first).toContain('the model is down');
        const interrupt = worker.send('m-2', 'interrupt');
        if (when === 'later') {
          await tick();
        }
        // The call for the message is taken, both times, and does not wait for the answer.
        await Promise.all([
          interrupt,
          worker.send('m-1', mode),
        ]);
        await harness.waitForIdle();
        expect(asked(worker)).toEqual([
          'm-2',
          'm-1',
        ]);
        // Its failed run, and the one it was sent again for.
        expect(worker.calls.filter(Boolean)).toHaveLength(2);
        expect(await told(harness.getAgentResponse(THREAD))).toBe('resolved');
        if (kind !== 'none') {
          expect(await statuses(worker)).toEqual({
            'm-1': 'answered',
            'm-2': 'answered',
          });
        }
      });
    }
  }
});

describe.each([
  'swap',
  'guarded',
] as const)('a steer sent before an interrupt and again after it, to a host that waits (%s)', (kind) => {
  for (const mode of STEERS) {
    it(`runs once here when its turn on another host failed between, ${mode}`, async () => {
      const disk = storageOf(kind);
      const other: Worker = new Worker(disk, async () => {
        if (other.calls.at(-1)) {
          throw new Error('the model is down');
        }
      });
      const here = new Worker(disk);
      here.reply();
      await other.send('m-0');
      await other.asked;
      await other.send('m-1');
      // It waits for the other host, which has the thread. So does what follows.
      await here.send('m-1', mode);
      await tick();
      await here.send('m-2', 'interrupt');
      await tick();
      await here.send('m-1', mode);
      await tick();
      expect(here.calls).toEqual([]);
      const response = told(here.harness.getAgentResponse(THREAD));
      other.reply();
      await other.harness.waitForIdle();
      await here.harness.waitForIdle();
      // The other host asked for it, and failed.
      expect(other.calls).toEqual([
        false,
        true,
      ]);
      // It was about to start a turn here when the interrupt came, and so goes ahead of that.
      expect(asked(here)).toEqual([
        'm-0',
        'm-1',
        'm-2',
      ]);
      expect(here.calls).toHaveLength(1);
      expect(await response).toBe('resolved');
      expect(await statuses(here)).toEqual({
        'm-0': 'answered',
        'm-1': 'answered',
        'm-2': 'answered',
      });
    });
  }
});

describe.each([
  'plain',
  'swap',
  'guarded',
] as const)('a message sent again after an abort, while an interrupt ends the start of its turn (%s)', (kind) => {
  it.each([
    2,
    4,
    6,
  ])('is answered once, whenever the abort comes (interrupt at operation %d)', async (opening) => {
    const answers: string[] = [];
    let isAborted = true;
    // The abort comes at each storage operation after that, until the thread rests before it.
    for (let at = 1; isAborted; at += 1) {
      const disk = storageOf(kind);
      await disk.set('session:t', {
        items: [],
        turn: {
          executionId: 'run-1',
          messageIds: [
            'm-1',
          ],
        },
      });
      let count = 0;
      const calls: Promise<unknown>[] = [];
      const worker: Worker = new Worker(
        gated(disk, async () => {
          await Bun.sleep(0);
          count += 1;
          if (count === opening) {
            calls.push(worker.send('m-4', 'interrupt'), worker.send('m-1'));
          }
          if (count === opening + at) {
            calls.push(worker.harness.abort(THREAD), worker.send('m-1', 'between-rounds'));
          }
        }),
      );
      worker.reply();
      calls.push(worker.send('m-1', 'between-rounds'));
      await Promise.all(calls);
      await worker.harness.waitForIdle();
      isAborted = calls.length > 3;
      // All that came since can still be running.
      await Promise.all(calls);
      await worker.harness.waitForIdle();
      if (isAborted) {
        answers.push(`${at}: ${(await statuses(worker))['m-1']}`);
      }
    }
    expect(answers.length).toBeGreaterThan(20);
    expect(answers.filter((answer) => !answer.endsWith('answered'))).toEqual([]);
  });
});

describe.each([
  'plain',
  'swap',
  'guarded',
] as const)('an interrupt that was answered, sent again while a later turn runs (%s)', (kind) => {
  it.each([
    'the host that answered it',
    'another host',
  ])('stops nothing on %s', async (where) => {
    const disk = storageOf(kind);
    let pause = Promise.resolve();
    const newWorker = (): Worker => {
      const worker = new Worker(disk, () => pause);
      worker.reply();
      return worker;
    };
    const first = newWorker();
    await first.send('m-2', 'interrupt');
    await first.harness.waitForIdle();
    const here = where === 'another host' ? newWorker() : first;
    const held = Promise.withResolvers<void>();
    pause = held.promise;
    await here.send('m-1');
    while (!here.calls.includes(true)) {
      await Bun.sleep(1);
    }
    await here.send('m-2', 'interrupt');
    expect(here.harness.getStatus(THREAD).kind).toBe('generating');
    held.resolve();
    await here.harness.waitForIdle();
    expect(here.calls.filter(Boolean)).toHaveLength(1);
    expect(await statuses(here)).toEqual({
      'm-1': 'answered',
      'm-2': 'answered',
    });
  });
});

describe.each([
  'plain',
  'swap',
  'guarded',
] as const)('an interrupt that was answered, sent again before an abort (%s)', (kind) => {
  it('does not give the turn up, so what comes between goes with the turn', async () => {
    const disk = storageOf(kind);
    const other = new Worker(disk);
    other.reply();
    await other.send('m-2', 'interrupt');
    await other.harness.waitForIdle();
    const here = await new Worker(disk).running();
    await here.send('m-2', 'interrupt');
    await here.send('m-1');
    const aborted = here.harness.abort(THREAD);
    here.reply();
    await aborted;
    await here.harness.waitForIdle();
    expect(here.calls).toEqual([
      true,
    ]);
    expect(await statuses(here)).toEqual({
      'm-1': 'dropped',
      'm-2': 'answered',
    });
  });
});

describe.each([
  'swap',
  'guarded',
] as const)('an interrupt that another host has, sent again as a turn opens here (%s)', (kind) => {
  it.each([
    'next-turn',
    'interrupt',
    ...STEERS,
  ] as const)('drops nothing, whenever it comes, %s', async (mode) => {
    // The copy comes at each storage operation of the turn, and the last ones after its end.
    const came = await Promise.all(
      Array.from(
        {
          length: 70,
        },
        (_, at) => copyAt(kind, mode, at + 1),
      ),
    );
    expect(came.filter((what) => what !== undefined).length).toBeGreaterThan(30);
    expect(came.at(-1)).toBeUndefined();
    const sent = came.filter((what) => what !== undefined);
    // As an `interrupt`, `m-1` gives the other host's turn up. Until that has ended, `m-2` is new, and a copy after.
    const ended = mode === 'interrupt' ? sent.indexOf(ONCE_EACH) : 0;
    expect(ended > 0).toBe(mode === 'interrupt');
    expect(sent).toEqual(sent.map((_, at) => (at < ended ? ONCE_MORE : ONCE_EACH)));
  });
});
