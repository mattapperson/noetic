/**
 * An `execute()` whose storage fails at any operation. When it resolved, the message is not lost;
 * when it rejected, its caller can send it again at any time, and it has its effect once (spec 23a
 * § New or a copy).
 */

import { describe, expect, it } from 'bun:test';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { approve, CountedThread, hear, send, statusOf, until } from './_counted';
import { faulty, gated, THREAD } from './_worker';

//#region Types

const MAX_OPS = 80;
const KINDS = [
  'plain',
  'swap',
  'guarded',
] as const;
const FAULTS = [
  'fails',
  'lands and fails',
] as const;
const MODES = [
  'next-turn',
  'next-item',
  'interrupt',
] as const;
/** What the thread does as the message is sent. */
const SCENES = [
  'rests',
  'gets another message',
  'runs a turn',
  'has a parked turn',
] as const;
/** When it is sent again. */
const TIMES = [
  'before it has started',
  'while it runs',
  'while it is parked',
  'once it is answered',
  'once it is given up',
] as const;
type Time = (typeof TIMES)[number];

interface Cell {
  readonly kind: (typeof KINDS)[number];
  readonly scene: (typeof SCENES)[number];
  readonly mode: (typeof MODES)[number];
  /** Whether the thread gave the message up before, so that it is new now. */
  readonly isAgain: boolean;
}

interface Attempt extends Cell {
  readonly fault: (typeof FAULTS)[number];
  readonly at: number;
}

//#endregion

//#region Helpers

const OTHER = 'other';
const PARKED = 'hold parked';
/** Runs every cell, and each time that a rejected message can be sent again: a quarter of an hour. */
const IS_FULL = process.env.SENT_AGAIN_FULL === '1';
/** How long one attempt may take. What waits longer hangs, and is reported as that. */
const ATTEMPT_MS = 4e3;

const quietly = (work: Promise<unknown>): Promise<unknown> => work.catch(() => undefined);

/** Has the thread give `text` up, and then do what `scene` says. */
async function setScene(
  thread: CountedThread,
  host: AgentHarness,
  {
    text,
    cell,
  }: {
    text: string;
    cell: Cell;
  },
): Promise<void> {
  if (cell.isAgain) {
    thread.hold(text);
    await send(host, text);
    await (text.startsWith('hold') ? hear(host) : until(() => thread.countOf(text) > 0));
    const aborted = host.abort(THREAD);
    thread.letGo();
    await aborted;
    await host.waitForIdle();
  }
  if (cell.scene === 'runs a turn') {
    thread.hold(OTHER);
    await send(host, OTHER);
    expect(await until(() => thread.countOf(OTHER) > 0, 5e3)).toBe(true);
  }
  if (cell.scene === 'has a parked turn') {
    await send(host, PARKED);
    await hear(host);
  }
}

interface Sent {
  readonly thread: CountedThread;
  readonly host: AgentHarness;
  readonly isRejected: boolean;
  /** How often the message had its effect before it was sent. */
  readonly before: number;
  readonly heard: Promise<string>;
  readonly isHit: () => boolean;
  /** The storage operation that failed. */
  readonly operation: () => string;
}

/** Sends `text` as the operation with number `at` from then fails. */
async function sendFailing(attempt: Attempt, text: string, isHeld: boolean): Promise<Sent> {
  const thread = new CountedThread(attempt.kind);
  const broken = faulty(thread.storage, attempt.fault);
  let count = 0;
  let failed = '';
  const host = thread.open(
    gated(broken.storage, (key, next) => {
      count += 1;
      if (count === attempt.at) {
        failed = `${next === undefined ? 'reads' : 'writes'} ${key.replace(/[\da-f-]{36}/, '…')}`;
      }
    }),
  );
  await setScene(thread, host, {
    text,
    cell: attempt,
  });
  const before = thread.countOf(text);
  if (isHeld) {
    thread.hold(text);
  }
  count = 0;
  broken.arm(attempt.at);
  const sent = send(host, text, {
    deliveryMode: attempt.mode,
  });
  const other =
    attempt.scene === 'gets another message' ? quietly(send(host, OTHER)) : Promise.resolve();
  const isRejected = await sent.then(
    () => false,
    () => true,
  );
  const heard = hear(host);
  await other;
  if (attempt.scene === 'rests' || attempt.scene === 'gets another message') {
    // The turn that it starts has operations too.
    await until(() => broken.isHit() || host.getStatus(THREAD).kind === 'idle');
  }
  broken.disarm();
  return {
    thread,
    host,
    isRejected,
    before,
    heard,
    isHit: broken.isHit,
    operation: () => failed,
  };
}

/** What `run` finds wrong at each operation, until it resolves undefined: none is left. */
async function eachOperation(
  cell: Cell,
  run: (attempt: Attempt) => Promise<string | undefined>,
): Promise<string[]> {
  const wrong: string[] = [];
  for (const fault of FAULTS) {
    for (let at = 1; at < MAX_OPS; at += 1) {
      const problem = await Promise.race([
        run({
          ...cell,
          fault,
          at,
        }),
        Bun.sleep(ATTEMPT_MS).then(() => 'hangs'),
      ]);
      if (problem === undefined) {
        break;
      }
      if (problem !== '') {
        wrong.push(`operation ${at} ${fault}: ${problem}`);
        if (process.env.RESEND_LOG) {
          console.log(JSON.stringify(cell), wrong.at(-1));
        }
      }
    }
  }
  return wrong;
}

const cellsOf = (kinds: readonly Cell['kind'][], scenes: readonly Cell['scene'][]): Cell[] =>
  kinds.flatMap((kind) =>
    scenes
      // Without `swap` no turn parks.
      .filter((scene) => kind !== 'plain' || scene !== 'has a parked turn')
      .flatMap((scene) =>
        MODES.flatMap((mode) =>
          [
            true,
            false,
          ].map((isAgain) => ({
            kind,
            scene,
            mode,
            isAgain,
          })),
        ),
      ),
  );

/** On a thread at rest the operations are mostly those of the turn, which are the same in each mode. */
const isNotOfTurn = ({ scene, mode, isAgain }: Cell): boolean =>
  scene === 'runs a turn' || scene === 'has a parked turn' || (isAgain && mode === 'next-turn');

//#endregion

describe('a message whose execute() resolved as an operation failed', () => {
  it.each(
    cellsOf(KINDS, SCENES).filter((cell) => IS_FULL || isNotOfTurn(cell)),
  )('is not lost: %j', async (cell) => {
    const wrong = await eachOperation(cell, async (attempt) => {
      const { thread, host, isRejected, before, heard, isHit, operation } = await sendFailing(
        attempt,
        'm-1',
        false,
      );
      await thread.finish([
        host,
      ]);
      const effects = thread.countOf('m-1') - before;
      const status = await statusOf(host, 'm-1');
      const answer = await heard;
      thread.stop();
      if (!isHit()) {
        return undefined;
      }
      // A turn that fails tells whoever waits.
      const isTold = effects === 0 && /disk|Cancelled/.test(answer) && status !== 'dropped';
      // Its effect is repeated only when it is the result that storage did not take.
      const isRepeat =
        effects > 1 && !/^(writes execution:…:ledger|reads turn-lease)/.test(operation());
      const problem = isRepeat ? 'ran twice' : thread.repeatsOf('m-1', before);
      return isRejected || isTold || (problem === '' && status !== 'dropped')
        ? ''
        : `${operation()}: ${problem}, ${effects} effects, ${status}, heard ${answer}`;
    });
    expect(wrong).toEqual([]);
  }, 1.2e5);
});

/** Has the message get to where it is to be sent again. Resolves whether it did. */
async function reach({ thread, host, before }: Sent, text: string, time: Time): Promise<boolean> {
  if (time === 'before it has started') {
    return true;
  }
  thread.letGo(OTHER);
  await quietly(approve(host, PARKED));
  if (time === 'while it is parked') {
    return until(async () =>
      (await host.pending(THREAD)).some(({ callId }) => callId === `call_${text}`),
    );
  }
  if (time === 'once it is answered') {
    return until(async () => (await statusOf(host, text)) === 'answered');
  }
  const isRunning = await until(() => thread.countOf(text) > before);
  if (time === 'once it is given up' && isRunning) {
    const aborted = host.abort(THREAD);
    thread.letGo();
    await aborted;
    await host.waitForIdle();
  }
  return isRunning;
}

/**
 * What is always run: every cell before the message has started, and every time for the one kind of
 * send that can be stored and reject, a steer of a parked turn that the harness could not wake.
 */
const isAlwaysRun = ({
  kind,
  scene,
  mode,
  isAgain,
  time,
  by,
}: Cell & {
  time: Time;
  by: string;
}): boolean =>
  scene === 'has a parked turn' && mode === 'next-item' && !isAgain
    ? true
    : isNotOfTurn({
        kind,
        scene,
        mode,
        isAgain,
      }) &&
      time === 'before it has started' &&
      by === (kind === 'plain' ? 'the same host' : 'another host');

describe('a message whose execute() rejected as an operation failed', () => {
  it.each(
    cellsOf(KINDS, [
      'rests',
      'runs a turn',
      'has a parked turn',
    ]).flatMap((cell) =>
      TIMES.flatMap((time) =>
        [
          'the same host',
          'another host',
        ].map((by) => ({
          ...cell,
          time,
          by,
        })),
      ).filter(
        (cell) =>
          (IS_FULL || isAlwaysRun(cell)) &&
          (cell.kind !== 'plain' ||
            (cell.time !== 'while it is parked' && cell.by === 'the same host')),
      ),
    ),
  )('has its effect once when it is sent again: %j', async ({ time, by, ...cell }) => {
    const text = time === 'while it is parked' ? 'hold m-1' : 'm-1';
    const wrong = await eachOperation(cell, async (attempt) => {
      const sent = await sendFailing(attempt, text, time !== 'once it is answered');
      const { thread, host, before } = sent;
      if (!sent.isHit() || !sent.isRejected) {
        thread.stop();
        return sent.isHit() ? '' : undefined;
      }
      const isThere = await reach(sent, text, time);
      const early = thread.countOf(text) - before;
      const second = by === 'the same host' ? host : thread.open();
      await send(second, text, {
        deliveryMode: cell.mode,
      });
      let heard = hear(second);
      if (time === 'while it is parked') {
        await heard;
        await quietly(approve(second, text));
        heard = hear(second);
      }
      await thread.finish([
        host,
        second,
      ]);
      const effects = thread.countOf(text) - before;
      const status = await statusOf(second, text);
      const answer = await heard;
      thread.stop();
      // Given up in between it is new: the caller asked for it to run once more.
      const isNew = time === 'once it is given up' && isThere;
      const problem = thread.repeatsOf(text, isNew ? before + early : before);
      if (process.env.RESEND_LOG && isThere && early > 0) {
        console.log('REACHED', JSON.stringify(attempt), time, by, sent.operation(), effects);
      }
      return problem === '' && effects <= (isNew ? early + 1 : 1) && status === 'answered'
        ? ''
        : `${sent.operation()}: ${problem}, ${effects} effects, ${early} of them before, ${status}, heard ${answer}`;
    });
    expect(wrong).toEqual([]);
  }, 1.2e5);
});
