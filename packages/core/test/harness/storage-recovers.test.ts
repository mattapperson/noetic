/**
 * One storage operation that goes wrong, whichever it is, costs a host at most the message that it
 * was for: that one can be sent again, and each later one is answered (spec 08 § Connections and Triggers).
 */

import { describe, expect, it } from 'bun:test';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { approve, CountedThread, hear, send, statusOf, until } from './_counted';
import { faulty, gated, THREAD } from './_worker';

//#region Types

const MAX_OPS = 200;
/** How long one attempt may take. What waits longer hangs, and is reported as that. */
const ATTEMPT_MS = 5e3;
const KINDS = [
  'plain',
  'swap',
  'guarded',
] as const;
const FAULTS = [
  'fails',
  'lands and fails',
] as const;
/** What the thread has when the host opens it. */
const SCENES = [
  'nothing',
  'an answer',
  'a parked turn',
  'a cut turn',
] as const;

interface Cell {
  readonly kind: (typeof KINDS)[number];
  readonly scene: (typeof SCENES)[number];
  readonly fault: (typeof FAULTS)[number];
}

//#endregion

//#region Helpers

const EARLIER = 'earlier';
const PARKED = 'hold earlier';
const quietly = (work: Promise<unknown>): Promise<unknown> => work.catch(() => undefined);

/** Has an earlier host leave the thread as `scene` says. */
async function setScene(thread: CountedThread, scene: Cell['scene']): Promise<void> {
  if (scene === 'nothing') {
    return;
  }
  if (scene === 'a cut turn') {
    const dying = faulty(thread.storage, 'fails');
    thread.hold(EARLIER);
    await send(thread.open(dying.storage), EARLIER);
    expect(await until(() => thread.countOf(EARLIER) > 0, 5e3)).toBe(true);
    dying.die();
    thread.letGo();
    await thread.expire();
    return;
  }
  const first = thread.open();
  await send(first, scene === 'a parked turn' ? PARKED : EARLIER);
  await hear(first);
  await first.waitForIdle();
  await thread.expire();
}

/** What is wrong with `text`, which was sent and had all the time it needs. */
async function problemOf(thread: CountedThread, host: AgentHarness, text: string): Promise<string> {
  const status = await statusOf(host, text);
  const problem = thread.repeatsOf(text) || (status === 'answered' ? '' : status);
  return problem && `${text} ${problem}`;
}

/** What is wrong after operation `at` failed, or undefined when there is no such operation. */
async function attempt({ kind, scene, fault }: Cell, at: number): Promise<string | undefined> {
  const thread = new CountedThread(kind);
  try {
    await setScene(thread, scene);
    const broken = faulty(thread.storage, fault);
    let count = 0;
    let operation = '';
    const host = thread.open(
      gated(broken.storage, (key, next) => {
        count += 1;
        if (count === at) {
          operation = `${next === undefined ? 'reads' : 'writes'} ${key.replace(/[\da-f-]{36}/, '…')}`;
        }
      }),
    );
    broken.arm(at);
    await quietly(send(host, 'm-1'));
    if (scene === 'a parked turn') {
      await quietly(approve(host));
    }
    await until(() => broken.isHit() || host.getStatus(THREAD).kind === 'idle', 1e3);
    await quietly(host.waitForIdle());
    broken.disarm();
    if (!broken.isHit()) {
      return undefined;
    }
    const problems: string[] = [];
    for (const text of [
      'm-1',
      'm-2',
    ]) {
      await send(host, text).catch((error: unknown) =>
        problems.push(`${text} is refused: ${String(error)}`),
      );
    }
    await thread.finish([
      host,
    ]);
    for (const text of [
      'm-1',
      'm-2',
    ]) {
      problems.push(await problemOf(thread, host, text));
    }
    await quietly(send(host, 'm-3'));
    const heard = await hear(host);
    problems.push(heard === 're: m-3' ? '' : `m-3 hears ${heard}`);
    const wrong = problems.filter((problem) => problem !== '');
    return wrong.length > 0 ? `operation ${at} ${operation}: ${wrong.join(', ')}` : '';
  } finally {
    thread.stop();
  }
}

//#endregion

describe('a host for which one storage operation went wrong', () => {
  it.each(
    KINDS.flatMap((kind) =>
      SCENES
        // Without `swap` no turn parks, and none is taken over.
        .filter((scene) => kind !== 'plain' || !scene.endsWith('turn'))
        .flatMap((scene) =>
          FAULTS.map((fault) => ({
            kind,
            scene,
            fault,
          })),
        ),
    ),
  )('answers every later message: %j', async (cell) => {
    const wrong: string[] = [];
    let at = 1;
    for (; at < MAX_OPS; at += 1) {
      const problem = await Promise.race([
        attempt(cell, at),
        Bun.sleep(ATTEMPT_MS).then(() => `operation ${at} hangs`),
      ]);
      if (problem === undefined) {
        break;
      }
      if (problem !== '') {
        wrong.push(problem);
      }
    }
    expect(wrong).toEqual([]);
    // Every operation was tried, those of the turn included.
    expect(at).toBeGreaterThan(30);
    expect(at).toBeLessThan(MAX_OPS);
  }, 1.2e5);
});
