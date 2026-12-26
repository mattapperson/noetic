/**
 * An abort that comes while a turn opens over one that another host stops just then. The new turn
 * has the lease but is not on record yet, and the turn that is has the only mark of a stop there is
 * room for: the abort looks again once the new turn is over, and is not refused.
 */

import { expect, it } from 'bun:test';
import { sleep } from '../_helpers';
import { RecordSchema, SESSION_KEY } from './_stored-thread';
import { storageOf, THREAD, Worker, waitingAt } from './_worker';

const MAX_OPS = 60;

it.each([
  'next-turn',
  'interrupt',
] as const)('stops it wherever it has got to (%s)', async (mode) => {
  const wrong: string[] = [];
  let at = 1;
  for (; at < MAX_OPS; at += 1) {
    const disk = storageOf('guarded');
    await disk.set(SESSION_KEY, {
      items: [],
      turn: {
        executionId: 'run-1',
        messageIds: [
          'm-0',
        ],
      },
    });
    const gate = waitingAt(disk);
    const worker = new Worker(gate.storage);
    const other = new Worker(disk);
    gate.arm(at);
    const sent = worker.send('m-1', mode);
    const isReached = await Promise.race([
      gate.reached,
      worker.asked.then(() => false),
    ]);
    const elsewhere = other.harness.abort(THREAD).catch(() => undefined);
    await sleep(3);
    const stopped = worker.harness.abort(THREAD).then(
      () => undefined,
      (error: unknown) => String(error),
    );
    await sleep(1);
    gate.goOn();
    worker.reply();
    const refused = await stopped;
    await Promise.all([
      sent.catch(() => undefined),
      elsewhere,
    ]);
    await worker.harness.waitForIdle();
    if (refused) {
      wrong.push(`operation ${at}: ${refused}, asked the model ${worker.calls.length} times`);
    }
    // Nothing of what was stopped is left to run: a wake finds nothing, and a new message is answered.
    const asked = worker.calls.length;
    await worker.harness.abort(THREAD);
    await worker.harness.wake(THREAD);
    await worker.harness.waitForIdle();
    if (worker.calls.length !== asked) {
      wrong.push(`operation ${at}: went on after the abort`);
    }
    await worker.send('m-2');
    await worker.harness.waitForIdle();
    const { turn, done } = RecordSchema.parse(await disk.get(SESSION_KEY));
    if (turn || !done.some(({ messageIds }) => messageIds.includes('m-2'))) {
      wrong.push(`operation ${at}: m-2 not answered, ${turn?.messageIds} left`);
    }
    await Promise.all([
      worker.harness.close(),
      other.harness.close(),
    ]);
    if (!isReached) {
      break;
    }
  }
  expect(wrong).toEqual([]);
  expect(at).toBeGreaterThan(15);
  expect(at).toBeLessThan(MAX_OPS);
}, 3e4);
