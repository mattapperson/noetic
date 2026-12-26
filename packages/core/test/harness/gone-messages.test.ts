// How each message stands on the thread's record (`StoredThread.messages`), above all which will
// get no answer (`dropped`): those of a turn that was interrupted, aborted or abandoned. One that
// still runs is not among them. See specs/23a-step-level-resume and specs/08-runtime.

import { describe, expect, it } from 'bun:test';
import type { StorageAdapter } from '@noetic-tools/context';
import type { ContextData, StoredMessage } from '@noetic-tools/types';
import { runCode } from '../../src/builders/step-builders';
import { AgentHarness } from '../../src/harness/agent-harness';
import { TURN_CUT_ABORT } from '../../src/runtime/durable/parking';
import { told } from '../_helpers';
import { gated, storageOf, THREAD, tick, Worker } from './_worker';

//#region Fixtures

const KINDS = [
  'swap',
  'guarded',
] as const;
const DOWN = new Error('the model is down');

type Kind = (typeof KINDS)[number];

/** `storage`, with `before` run ahead of each swap of `key`. It is given what is written, as JSON. */
function watched(
  storage: StorageAdapter,
  key: string,
  before: (row: string) => unknown,
): StorageAdapter {
  return gated(storage, (at, next) =>
    at === key && next !== undefined ? before(JSON.stringify(next)) : undefined,
  );
}

class Rig extends Worker {
  constructor(storage: StorageAdapter = storageOf('swap')) {
    super(storage);
  }

  abort(): Promise<unknown> {
    return this.harness.abort(THREAD);
  }

  /** Lets the model reply, or fail, and waits for what follows. */
  async done(error?: Error): Promise<void> {
    this.reply(error);
    await this.harness.waitForIdle();
  }

  /** `m-1 dropped, m-2 answered`: how the messages stand, by id. */
  async standing(): Promise<string> {
    const messages: ReadonlyArray<StoredMessage> =
      (await this.harness.getStoredThread('t'))?.messages ?? [];
    return messages
      .map(({ id, status }) => `${id} ${status}`)
      .toSorted()
      .join(', ');
  }
}

/** Another Worker has the thread for `ms`. */
const holdLease = (storage: StorageAdapter, ms = 200, more: object = {}): Promise<void> =>
  storage.set('turn-lease:t', {
    term: 9,
    holder: 'another-worker',
    heldUntil: ms && Date.now() + ms,
    ...more,
  });

/** `ids` is a list with spaces. */
const unanswered = (ids: string, status: 'dropped' | 'retry' = 'dropped') =>
  ids.split(' ').map((id) => ({
    id,
    status,
  }));

const saveThread = (storage: StorageAdapter, record: object): Promise<void> =>
  storage.set('session:t', {
    items: [],
    ...record,
  });

/** A turn that failed, having taken the steer `s-1`. */
async function failedTurn(ids: string, kind: Kind = 'swap'): Promise<StorageAdapter> {
  const storage = storageOf(kind);
  const rig = await new Rig(storage).running();
  await rig.done(DOWN);
  await rig.harness.close();
  const record = await storage.get<{
    turn: object;
  }>('session:t');
  await saveThread(storage, {
    ...record,
    turn: {
      ...record?.turn,
      messageIds: ids.split(' '),
      takenSteers: 's-1'.split(' '),
    },
  });
  return storage;
}

//#endregion

describe('messages that get no answer', () => {
  it('are named when their turn is interrupted, and the one that replaced it is not', async () => {
    const rig = await new Rig().running();
    await rig.send('m-2', 'interrupt');
    await rig.done();
    expect(await rig.standing()).toBe('m-1 dropped, m-2 answered');
  });

  it.each([
    'waiting for the lease',
    'running',
    'parked',
  ])('are never named while they are queued again, %s', async (state) => {
    const written: string[] = [];
    const plain = storageOf('swap');
    const rig = new Rig(watched(plain, 'session:t', (row) => written.push(row)));
    if (state === 'running') {
      await rig.running();
    } else if (state === 'parked') {
      await saveThread(plain, {
        turn: {
          executionId: 'run-1',
          messageIds: 'm-1'.split(' '),
          parked: {},
        },
      });
    } else {
      await holdLease(plain);
      await rig.send('m-1');
      await tick();
    }
    await rig.send('m-1', 'interrupt');
    await rig.done();
    // Not even in between: another Worker that looks then would take it for given up.
    expect(written.join()).toContain('"done"');
    expect(written.join()).not.toContain('"dropped"');
  });

  it.each(KINDS)('are named when their turn is aborted, until sent again (%s)', async (kind) => {
    const rig = await new Rig(storageOf(kind)).running();
    const aborted = rig.abort();
    await rig.done();
    await aborted;
    expect(await rig.standing()).toBe('m-1 dropped');
    await rig.send('m-1');
    await rig.done();
    expect(await rig.standing()).toBe('m-1 answered');
  });

  // One that comes again is a copy, and marks the turn. Whatever is sent next gives up the copy too.
  it.each(KINDS)('are all of a resumed turn, when an interrupt ends it (%s)', async (kind) => {
    const rig = new Rig(await failedTurn('m-1 m-2', kind));
    await rig.send('m-2');
    await rig.harness.wake();
    await rig.asked;
    await rig.send('m-2');
    await rig.send('m-3', 'interrupt');
    await rig.done();
    expect(await rig.standing()).toBe('m-1 dropped, m-2 dropped, m-3 answered, s-1 dropped');
  });

  it.each(KINDS)('are all of a parked turn, when an interrupt replaces it (%s)', async (kind) => {
    const storage = storageOf(kind);
    await saveThread(storage, {
      turn: {
        executionId: 'run-1',
        messageIds: 'm-1 m-2'.split(' '),
        parked: {},
      },
    });
    const rig = new Rig(storage);
    await rig.send('m-3', 'interrupt');
    await rig.done();
    expect(await rig.standing()).toBe('m-1 dropped, m-2 dropped, m-3 answered');
  });

  it('are named when they are aborted while they wait for the lease, and run when they are interrupted', async () => {
    const storage = storageOf('swap');
    await holdLease(storage);
    const rig = new Rig(storage);
    await rig.send('m-1');
    await tick();
    await rig.abort();
    expect(await rig.standing()).toBe('m-1 dropped');
    await rig.send('m-2');
    await tick();
    await rig.send('m-3', 'interrupt');
    await rig.done();
    expect(await rig.standing()).toBe('m-1 dropped, m-2 answered, m-3 answered');
  });

  it('leave alone those queued with them, also when they are given up as the turn begins', async () => {
    const plain = storageOf('swap');
    let isLate = false;
    const rig = new Rig(
      watched(plain, 'session:t', async (row) => {
        if (!isLate && row.includes('["m-2","m-3"]')) {
          isLate = true;
          await saveThread(plain, {
            unanswered: unanswered('m-0 m-1 m-2'),
          });
        }
      }),
    );
    await holdLease(plain);
    for (const id of 'm-0 m-1 m-2 m-3'.split(' ')) {
      await rig.send(id);
    }
    await tick();
    await saveThread(plain, {
      unanswered: unanswered('m-0 m-1'),
    });
    await rig.done();
    expect(isLate).toBe(true);
    expect(await rig.standing()).toBe('m-0 dropped, m-1 dropped, m-2 dropped, m-3 answered');
  });

  it('are not those of a turn that was replaced as a Worker waited to wake it', async () => {
    const storage = await failedTurn('m-1');
    const waking = new Rig(storage);
    const other = new Rig(storage);
    await holdLease(storage);
    const woken = waking.harness.wake(THREAD);
    await tick();
    await saveThread(storage, {
      unanswered: unanswered('m-1', 'retry'),
    });
    await other.send('m-1');
    await tick();
    await waking.send('m-2', 'interrupt');
    await woken;
    waking.reply();
    await other.done();
    await waking.done();
    expect(await other.standing()).toBe('m-1 answered, m-2 answered');
  });

  it('are not kept once answered: a copy of a steer that comes as its turn ends goes', async () => {
    const plain = storageOf('swap');
    const turn = {
      messageIds: 'm-1'.split(' '),
      steers: 's-1'.split(' '),
      text: 'done',
    };
    const rig = await new Rig(
      watched(plain, 'session:t', (row) =>
        row.includes('"steers":[{"id":"s-1"') && !row.includes('"done"')
          ? saveThread(plain, {
              done: Array(1).fill(turn),
            })
          : undefined,
      ),
    ).running();
    await rig.send('s-1', 'next-item');
    const row = JSON.stringify(await plain.get('session:t'));
    expect(row).toContain('"done"');
    expect(row).not.toContain('"steers":[{');
    await rig.done();
  });

  it('are those of an aborted turn that a wake ends, and what was kept behind it runs', async () => {
    const storage = storageOf('guarded');
    await holdLease(storage, 0, {
      cancelled: {
        executionId: 'run-1',
      },
    });
    await saveThread(storage, {
      turn: {
        executionId: 'run-1',
        messageIds: 'm-1'.split(' '),
        stopped: {
          at: 1,
          reason: 'aborted',
        },
      },
      unanswered: unanswered('m-1'),
      steers: [
        {
          id: 'm-2',
          input: 'm-2',
          deliveryMode: 'next-turn',
          enqueuedAt: 1,
        },
      ],
    });
    const rig = new Rig(storage);
    expect(await rig.harness.wake()).toHaveLength(1);
    await rig.done();
    await tick();
    await rig.done();
    expect((await rig.harness.getStoredThread('t'))?.turn).toBeUndefined();
    expect(await rig.standing()).toBe('m-1 dropped, m-2 answered');
  });

  it('do not include those of a failed turn, which are to retry once it is replaced', async () => {
    const rig = new Rig(await failedTurn('m-1'));
    expect((await rig.harness.getStoredThread('t'))?.turn?.stopped).toBe(true);
    expect(await rig.standing()).toBe('');
    await rig.send('m-2');
    await rig.done();
    expect(await rig.standing()).toBe('m-1 retry, m-2 answered, s-1 retry');
  });

  it('do not include those of a turn that was cut as often as it may be', async () => {
    const harness = new AgentHarness({
      name: 'gone',
      params: {},
      agentGraph: runCode<ContextData, string, string>({
        id: 'cut',
        execute: async (_input, ctx) => {
          ctx.abort(TURN_CUT_ABORT);
          throw new Error('the agent went away');
        },
      }),
      environment: {
        storage: {
          adapter: storageOf('guarded'),
        },
      },
    });
    await harness.execute('go', THREAD);
    await harness.waitForIdle();
    const stored = await harness.getStoredThread('t');
    expect(stored?.turn?.stopped).toBe(true);
    expect(stored?.messages).toBeUndefined();
  });

  it('are named when their turn was aborted, though its Worker died before it could say so', async () => {
    const storage = await failedTurn('m-1', 'guarded');
    const rig = new Rig(storage);
    const executionId = (await rig.harness.getStoredThread('t'))?.turn?.executionId;
    // An abort goes on the lease first, then on the record.
    await holdLease(storage, 0, {
      cancelled: {
        executionId,
      },
    });
    await rig.send('m-2');
    await rig.done();
    expect(await rig.standing()).toBe('m-1 dropped, m-2 answered, s-1 dropped');
  });

  it('have one status each: a steer goes from `retry` to `answered`, or to `dropped`', async () => {
    const storage = await failedTurn('m-0 m-1');
    const rig = new Rig(storage);
    await rig.send('m-2');
    await rig.asked;
    expect(await rig.standing()).toBe('m-0 retry, m-1 retry, s-1 retry');
    await rig.send('s-1', 'between-rounds');
    await rig.done();
    expect(await rig.standing()).toBe('m-0 retry, m-1 retry, m-2 answered, s-1 answered');
    // It stays so once that answer is no longer remembered: the record has no other status left.
    const record = await storage.get<{
      unanswered: object;
    }>('session:t');
    expect(JSON.stringify(record?.unanswered)).not.toContain('s-1');
    await holdLease(storage, 6e4);
    await rig.send('m-1');
    await tick();
    await rig.abort();
    expect(await rig.standing()).toBe('m-0 retry, m-1 dropped, m-2 answered, s-1 answered');
  });

  it('are those of an aborted turn that were not sent again: the others start their own', async () => {
    const storage = await failedTurn('m-0 m-1');
    const rig = new Rig(storage);
    await rig.abort();
    expect(await rig.standing()).toBe('m-0 dropped, m-1 dropped, s-1 dropped');
    await holdLease(storage);
    await rig.send('m-1');
    await tick();
    expect(await rig.standing()).toBe('m-0 dropped, m-1 retry, s-1 dropped');
    await rig.done();
    expect(await rig.standing()).toBe('m-0 dropped, m-1 answered, s-1 dropped');
  });

  it('do not run by a wake of their turn that is aborted as it begins, though some were sent again', async () => {
    const storage = await failedTurn('m-0 m-1');
    const record = await storage.get<{
      turn: {
        executionId: string;
      };
    }>('session:t');
    let begun = 0;
    const rig = new Rig(
      watched(storage, 'session:t', async (row) => {
        begun += row.includes('"stopped"') ? 0 : 1;
        if (begun === 1) {
          await saveThread(storage, {
            ...record,
            unanswered: unanswered('m-0'),
          });
        }
      }),
    );
    await rig.harness.wake({
      ...THREAD,
      executionId: record?.turn.executionId,
    });
    await rig.done();
    expect(begun).toBe(1);
    expect(await rig.standing()).toBe('m-0 dropped, m-1 retry');
  });

  it('are not those another Worker runs before their abort here is over', async () => {
    const storage = storageOf('swap');
    const other = new Rig(storage);
    let isAborting = false;
    const rig: Rig = new Rig({
      ...storage,
      get: async <T>(key: string) => {
        const row = JSON.stringify(await storage.get(key)) ?? '';
        if (isAborting && row.includes('"dropped"')) {
          isAborting = false;
          await other.running();
          await other.done(DOWN);
        }
        return storage.get<T>(key);
      },
    });
    await holdLease(storage);
    await rig.send('m-1');
    await tick();
    isAborting = true;
    await rig.abort();
    expect(isAborting).toBe(false);
    // That turn failed, and nobody gave it up.
    expect(await other.standing()).toBe('');
  });

  it('are not those sent again as the abort of their failed turn looks for it once more', async () => {
    const storage = await failedTurn('m-1');
    let isAborting = false;
    let again: Promise<unknown> | undefined;
    const rig: Rig = new Rig({
      ...storage,
      get: async <T>(key: string) => {
        const row = await storage.get<T>(key);
        if (isAborting && key === 'session:t' && JSON.stringify(row).includes('"sentAgain"')) {
          isAborting = false;
          // It lands once this read is over, before what the abort does next.
          again = rig.running();
        }
        return row;
      },
    });
    await rig.standing();
    isAborting = true;
    await rig.abort();
    await again;
    await rig.done();
    expect(await rig.standing()).toContain('m-1 answered');
  });

  it('are not those sent again as their failed turn, about to be resumed, is aborted', async () => {
    const storage = await failedTurn('m-1', 'guarded');
    await holdLease(storage);
    // A cancellation that comes late: the message sent again is running by then.
    const rig: Rig = new Rig(
      watched(storage, 'turn-lease:t', (row) =>
        row.includes('"cancelled"') ? rig.asked : undefined,
      ),
    );
    await rig.send('m-1');
    await tick();
    const aborted = rig.abort();
    await rig.send('m-1');
    await aborted;
    await rig.done();
    expect(await rig.standing()).toContain('m-1 answered');
  });

  it.each([
    'waits to run it too',
    'has nothing in hand',
  ])('of a turn that runs elsewhere, when a Worker that %s aborts', async (state) => {
    const storage = storageOf('swap');
    const running = await new Rig(storage).running();
    const other = new Rig(storage);
    if (state.startsWith('waits')) {
      await other.send('m-1');
      await tick();
    }
    await other.abort();
    await running.done();
    expect(await other.standing()).toBe('m-1 dropped');
  });

  it('are not those sent again before the delivery that was aborted could begin', async () => {
    const storage = storageOf('swap');
    const other = new Rig(storage);
    const steps: string[] = [];
    const rig: Rig = new Rig({
      ...storage,
      get: async <T>(key: string) => {
        const { holder } =
          (await storage.get<{
            holder?: string;
          }>('turn-lease:t')) ?? {};
        if (key === 'session:t' && holder && steps.length === 0) {
          steps.push('aborted');
          void rig.abort();
        }
        return storage.get<T>(key);
      },
      swap: async (key, from, to) => {
        const hasSwapped = (await storage.swap?.(key, from, to)) ?? false;
        if (steps.length === 1 && JSON.stringify(to).includes('"dropped"')) {
          steps.push('sent again');
          await other.send('m-1');
        }
        return hasSwapped;
      },
    });
    await rig.send('m-1');
    await rig.done();
    await other.done();
    expect(steps).toHaveLength(2);
    expect(await other.standing()).toBe('m-1 answered');
  });

  it('do not run where they waited for the lease, and that Worker is told', async () => {
    const storage = storageOf('swap');
    await holdLease(storage);
    const rig = new Rig(storage);
    await rig.send('m-1');
    await tick();
    await saveThread(storage, {
      unanswered: unanswered('m-1'),
    });
    rig.reply();
    expect(await told(rig.harness.getAgentResponse(THREAD))).toContain('given up');
    expect(await rig.standing()).toBe('m-1 dropped');
  });

  it('are refused once, though the thread keeps another that would have joined them', async () => {
    const storage = storageOf('guarded');
    await holdLease(storage);
    const rig = new Rig(storage);
    await rig.send('m-1');
    await tick();
    await saveThread(storage, {
      unanswered: unanswered('m-1'),
      steers: [
        {
          id: 'm-0',
          input: 'm-0',
          deliveryMode: 'next-turn',
          enqueuedAt: Date.now(),
        },
      ],
    });
    rig.reply();
    expect(await told(rig.harness.getAgentResponse(THREAD))).toContain('given up');
    await rig.harness.waitForIdle();
    await rig.harness.wake(THREAD);
    await rig.done();
    expect(await rig.standing()).toBe('m-0 answered, m-1 dropped');
  });

  it('do not include an answered one that an older version kept all the same', async () => {
    const storage = storageOf('swap');
    await saveThread(storage, {
      done: Array(1).fill({
        messageIds: 'm-1'.split(' '),
        text: 'done',
      }),
      steers: Array(1).fill({
        id: 'm-1',
        input: 'm-1',
        deliveryMode: 'next-turn',
        enqueuedAt: 1,
      }),
    });
    expect(await new Rig(storage).standing()).toBe('m-1 answered');
  });

  it('are the last hundred', async () => {
    const storage = storageOf('swap');
    await saveThread(storage, {
      unanswered: unanswered(Array.from(Array(100), (_, n) => `old-${n}`).join(' ')),
    });
    const rig = await new Rig(storage).running();
    void rig.abort();
    await rig.done();
    const standing = (await rig.standing()).split(', ');
    expect(standing).toHaveLength(100);
    expect(standing).toContain('m-1 dropped');
    expect(standing).not.toContain('old-0 dropped');
  });
});
