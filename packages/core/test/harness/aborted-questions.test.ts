/**
 * What an aborted turn asked (spec 23a § Sessions, spec 08 § Held tool calls): nobody is offered it
 * or can answer it once the record says that the turn was stopped, and it is cleared only once the
 * turn is off the record, so that no host clears what another one asks.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { ContextData, StorageAdapter } from '@noetic-tools/types';
import { isNoeticError } from '@noetic-tools/types';
import { inParallel } from '../../src/builders/control-flow-builders';
import { runCode } from '../../src/builders/step-builders';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { holding } from './_holding-storage';
import { isCleared } from './_stored-thread';
import type { Agent } from './_two-holds';
import {
  allow,
  as,
  ignore,
  LEASE,
  leftIn,
  park,
  RECORD,
  STORAGES,
  savedTurn,
  sentTexts,
  settle,
  stopServers,
  THREAD,
  twoHolds,
  untilOpen,
  userText,
  within,
  writing,
} from './_two-holds';

//#region Fixtures

afterEach(stopServers);

/** Long enough that no turn parks. */
const LIVE = 6e4;
const BOTH = [
  'a',
  'b',
];
const ALLOW_BOTH = [
  allow('a'),
  allow('b'),
];

/** Resolves once the thread waits for a person. */
function untilAsked(harness: AgentHarness): Promise<void> {
  const asked = async (): Promise<void> => {
    while ((await harness.pending(THREAD)).length === 0) {
      await Bun.sleep(1);
    }
  };
  return within(asked(), 'the question');
}

/** An open graph whose one path fails before the agent, and is held. */
const failingPath = (_agent: Agent): Agent =>
  inParallel<ContextData, string, string>({
    id: 'graph',
    mode: 'settle',
    onFailure: 'hold',
    paths: [
      runCode<ContextData, string, string>({
        id: 'path',
        execute: async () => {
          throw new Error('no luck');
        },
      }),
    ],
    merge: () => 'merged',
  });

const isStopped = async (storage: StorageAdapter): Promise<boolean> =>
  (await savedTurn(storage))?.stopped !== undefined;

const refusalOf = (sent: Promise<unknown>): Promise<string> =>
  sent.then(
    () => 'accepted',
    (error: unknown) => {
      assert(isNoeticError(error));
      return error.noeticError.kind;
    },
  );

/** The held calls that storage has, whoever may be offered them. */
async function heldIn(storage: StorageAdapter): Promise<string[]> {
  const keys = (await storage.list('execution:')).filter((key) => key.includes(':held:'));
  const values = await Promise.all(keys.map((key) => storage.get<unknown>(key)));
  return keys.filter((_key, index) => !isCleared(values[index]));
}

/** A turn that runs on `harness` and waits for both answers. */
async function asks(harness: AgentHarness): Promise<void> {
  await harness.execute('go', as('start'));
  void ignore(harness.getAgentResponse(THREAD));
  await untilOpen(harness, BOTH);
}

/** The aborted turn's message again, on a host that then gets both answers. */
async function asksAgain(harness: AgentHarness): Promise<void> {
  await harness.execute('go', as('start'));
  await untilOpen(harness, BOTH);
  await harness.execute(ALLOW_BOTH, THREAD);
  await within(harness.waitForIdle(), 'the turn');
}

//#endregion

describe.each([
  ...STORAGES,
])('what an aborted turn asked (storage: $kind)', ({ kind, make }) => {
  it('is not offered, takes no answer, and goes once a new turn takes its place', async () => {
    const storage = make();
    const { open, runs, server } = twoHolds();
    const harness = open(storage, LIVE);
    await asks(harness);
    await harness.abort(THREAD);
    const other = open(storage, LIVE);
    for (const host of [
      harness,
      other,
    ]) {
      expect(await host.pending(THREAD)).toEqual([]);
      expect(await refusalOf(host.execute(allow('a'), THREAD))).toBe('hold_refused');
      // The message goes with the decision that is refused.
      expect(
        await refusalOf(
          host.execute(
            [
              allow('a'),
              userText('more'),
            ],
            as('more'),
          ),
        ),
      ).toBe('hold_refused');
    }
    expect(sentTexts(server)).not.toContain('more');

    await harness.execute('another', as('another'));
    await untilOpen(harness, BOTH);
    await harness.execute(ALLOW_BOTH, THREAD);
    await within(harness.waitForIdle(), 'the next turn');
    expect(runs).toEqual(BOTH);
    expect(await heldIn(storage)).toEqual([]);
  });

  it('takes an answer right before the stop is stored, and none right after', async () => {
    for (const isAfter of [
      false,
      true,
    ]) {
      const storage = make();
      const { open, runs } = twoHolds();
      let said: string | undefined;
      let isAborting = false;
      const say = async (): Promise<void> => {
        said ??= await refusalOf(open(storage, LIVE).execute(allow('a'), THREAD));
      };
      const held = holding(
        writing(storage, async (key) => {
          if (isAfter && isAborting && key === RECORD && (await isStopped(storage))) {
            isAborting = false;
            await say();
          }
        }),
        ({ name, key }) => !isAfter && isAborting && name === 'write' && key === RECORD,
      );
      const harness = open(held.adapter, LIVE);
      await asks(harness);
      isAborting = true;
      const abort = harness.abort(THREAD);
      if (!isAfter) {
        await within(held.reached, 'the stop');
        // Its host has the lease, and hears of the answer as it looks.
        await Promise.race([
          say(),
          Bun.sleep(50),
        ]);
        held.release();
      }
      await within(abort, 'the abort');
      await settle();
      expect(said).toBe(isAfter ? 'hold_refused' : 'accepted');
      // Asked before the abort, it is no reason to start the tool after it.
      expect(runs.length).toBeLessThan(2);
      expect(await harness.pending(THREAD)).toEqual([]);
    }
  });

  it.each([
    'parked',
    'stuck',
  ])('is not offered while a %s turn that was aborted is still to be dropped', async (rest) => {
    const storage = make();
    if (!storage.swap) {
      // No turn parks there.
      return;
    }
    const { open } = twoHolds();
    const parked = open(storage);
    await park(parked, as('start'));
    await parked.close();
    const record = await storage.get<{
      turn: object;
    }>(RECORD);
    assert(record);
    // Storage took the stop, and failed as the turn was to go.
    await storage.set(RECORD, {
      ...record,
      turn: {
        ...record.turn,
        ...(rest === 'stuck' && {
          parked: undefined,
          stuck: {
            path: 'x',
            from: 'v1',
            to: 'v2',
          },
        }),
        stopped: {
          at: 1,
          reason: 'aborted',
        },
      },
    });
    const next = open(storage, LIVE);
    expect(await next.pending(THREAD)).toEqual([]);
    expect(await refusalOf(next.execute(allow('a'), THREAD))).toBe('hold_refused');
    await next.abort(THREAD);
    expect(await savedTurn(storage)).toBeUndefined();
    expect(await heldIn(storage)).toEqual([]);
  });

  it.each([
    {
      what: 'by a call',
      callId: 'call_a',
    },
    {
      what: 'by a call whose record does not say the thread',
      callId: 'call_a',
      isOld: true,
    },
    {
      what: 'by a path',
      callId: 'path',
      wrap: failingPath,
    },
  ])('takes no answer that names the execution, $what', async ({ callId, wrap, isOld = false }) => {
    const storage = make();
    const { open, runs } = twoHolds();
    const first = open(storage, LIVE, {
      wrap,
    });
    await first.execute('go', as('start'));
    void ignore(first.getAgentResponse(THREAD));
    await untilAsked(first);
    const executionId = (await savedTurn(storage))?.executionId;
    assert(executionId);
    const byName = {
      ...allow('a'),
      callId,
      executionId,
    };
    const left = await leftIn(storage, make);
    if (isOld) {
      for (const key of (await left.list('execution:')).filter((each) => each.includes(':held:'))) {
        const { threadId, ...old } = (await left.get<Record<string, unknown>>(key)) ?? {};
        expect(threadId).toBe(THREAD.threadId);
        await left.set(key, old);
      }
    }
    const next = open(left, LIVE, {
      wrap,
    });
    // Still a turn that can go on: it is offered and takes the answer.
    const offered = await next.pending({
      executionId,
    });
    expect(offered.length).toBeGreaterThan(0);
    const record = await left.get<{
      turn: object;
    }>(RECORD);
    assert(record);
    await left.set(RECORD, {
      ...record,
      turn: {
        ...record.turn,
        stopped: {
          at: 1,
          reason: 'aborted',
        },
      },
    });
    if (!isOld) {
      expect(
        await next.pending({
          executionId,
        }),
      ).toEqual([]);
      // Whichever thread the call is made on.
      expect(await refusalOf(next.execute(byName))).toBe('hold_refused');
    }
    expect(await refusalOf(next.execute(byName, THREAD))).toBe('hold_refused');
    expect(runs).toEqual([]);
    await next.execute('go', as('start'));
    await settle();
    expect(runs).toEqual([]);
    await ignore(next.abort(THREAD));
    await ignore(first.abort(THREAD));
  });

  it('is not shown as a path of the thread once the turn was aborted', async () => {
    const storage = make();
    const { open } = twoHolds();
    const wrap = {
      wrap: (agent: Agent): Agent =>
        inParallel<ContextData, string, string>({
          id: 'graph',
          mode: 'settle',
          onFailure: 'hold',
          paths: [
            agent,
          ],
          merge: () => 'merged',
        }),
    };
    await asks(open(storage, LIVE, wrap));
    const left = await leftIn(storage, make);
    const next = open(left, LIVE, wrap);
    expect((await next.getStoredThread(THREAD.threadId))?.paths).toHaveLength(1);
    const record = await left.get<{
      turn: object;
    }>(RECORD);
    assert(record);
    // Storage took the stop, and its host died before the turn was off the record.
    await left.set(RECORD, {
      ...record,
      turn: {
        ...record.turn,
        stopped: {
          at: 1,
          reason: 'aborted',
        },
      },
    });
    const stored = await next.getStoredThread(THREAD.threadId);
    expect(stored?.turn?.stopped).toBe(true);
    expect(stored?.paths).toBeUndefined();
  });

  it('is settled as cancelled at once for a handler of the host that aborts', async () => {
    const settled: unknown[] = [];
    const { open } = twoHolds();
    const harness = open(make(), LIVE, {
      onHeld: async (_held, { signal }) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve());
        });
        settled.push(signal.reason);
        return undefined;
      },
    });
    await asks(harness);
    await harness.abort(THREAD);
    expect(settled).toMatchObject([
      {
        callId: 'call_a',
        by: 'cancelled',
      },
      {
        callId: 'call_b',
        by: 'cancelled',
      },
    ]);
  });

  it('takes no answer from a handler that another host aborted the turn of', async () => {
    const storage = make();
    if (!storage.swap) {
      return;
    }
    const answer = Promise.withResolvers<void>();
    const failures: string[] = [];
    const { open, runs } = twoHolds();
    const harness = open(storage, LIVE, {
      onHeld: async () => {
        await answer.promise;
        return {
          action: 'allow',
        };
      },
      onHeldFailed: (_held, { error }) => {
        failures.push(String(error));
      },
    });
    await asks(harness);
    const abort = open(storage, LIVE).abort(THREAD);
    await abort;
    answer.resolve();
    await settle();
    for (const key of await heldIn(storage)) {
      expect(await storage.get(key)).not.toHaveProperty('resolution');
    }
    expect(runs).toEqual([]);
    expect(failures.filter((failure) => !failure.includes('aborted'))).toEqual([]);
  });

  it('is no matter of a host that stalls anywhere after the stop, while another has the turn', async () => {
    if (!make().swap) {
      return;
    }
    const isOfClear = new Set([
      'list',
      'clear',
      'delete',
    ]);
    for (let at = 1; ; at += 1) {
      const storage = make();
      const first = twoHolds();
      let isAborting = false;
      let seen = 0;
      const held = holding(
        writing(storage, async (key) => {
          isAborting ||= key === RECORD && (await isStopped(storage));
        }),
        ({ name, key }) => {
          seen += isAborting && isOfClear.has(name) && key.startsWith('execution:') ? 1 : 0;
          return seen === at;
        },
      );
      const slow = first.open(held.adapter, LIVE);
      await asks(slow);
      const abort = ignore(slow.abort(THREAD));
      const isHeld = await Promise.race([
        held.reached.then(() => true),
        abort.then(() => settle()).then(() => false),
      ]);
      await storage.delete(LEASE);
      const second = twoHolds();
      const next = second.open(storage, LIVE);
      await next.execute('go', as('start'));
      await untilOpen(next, BOTH);
      await next.execute(allow('a'), THREAD);
      held.release();
      await within(abort, 'the abort');
      await settle();
      await untilOpen(next, [
        'b',
      ]);
      await next.execute(allow('b'), THREAD);
      await within(next.waitForIdle(), 'the turn');
      expect(second.runs).toEqual(BOTH);
      expect(first.runs).toEqual([]);
      if (!isHeld) {
        break;
      }
    }
  }, 2e4);

  it('stays out of sight when its host dies at any moment after the stop, until the message comes again', async () => {
    let tried = 0;
    for (let at = 1; ; at += 1) {
      const storage = make();
      let left: StorageAdapter | undefined;
      let writes = 0;
      const { open } = twoHolds();
      const dying = open(
        writing(storage, async () => {
          const turn = await savedTurn(storage);
          writes += turn === undefined || turn.stopped ? 1 : 0;
          if (writes === at && !left) {
            left = await leftIn(storage, make);
          }
        }),
        LIVE,
      );
      await asks(dying);
      // Up to here the turn was not on record, too.
      writes = 0;
      left = undefined;
      await dying.abort(THREAD);
      await settle();
      if (!left) {
        break;
      }
      tried = at;
      const { open: openNext, runs } = twoHolds();
      const next = openNext(left, LIVE);
      expect(await next.pending(THREAD)).toEqual([]);
      expect(await refusalOf(next.execute(allow('a'), THREAD))).toBe('hold_refused');
      await asksAgain(next);
      expect(runs).toEqual(BOTH);
    }
    expect(tried).toBeGreaterThan(0);
  });

  it('is asked still when storage refuses the stop, and can be answered', async () => {
    const storage = make();
    const { open, runs } = twoHolds();
    let isBroken = false;
    const { swap, swapGuarded } = storage;
    const refuse = async <T>(key: string, write: () => Promise<T>): Promise<T> => {
      if (isBroken && (key === RECORD || key === LEASE)) {
        throw new Error('disk');
      }
      return write();
    };
    const harness = open(
      {
        ...storage,
        set: (key, value) => refuse(key, () => storage.set(key, value)),
        ...(swap && {
          swap: (key, prev, next) => refuse(key, () => swap(key, prev, next)),
        }),
        ...(swapGuarded && {
          swapGuarded: (change) => refuse(change.key, () => swapGuarded(change)),
        }),
      },
      LIVE,
    );
    await asks(harness);
    isBroken = true;
    expect(await refusalOf(harness.abort(THREAD).catch(() => Promise.resolve()))).toBe('accepted');
    await settle();
    isBroken = false;
    expect(await isStopped(storage)).toBe(false);
    await storage.delete(LEASE);
    const next = open(storage, LIVE);
    await untilOpen(next, BOTH);
    await next.execute(ALLOW_BOTH, THREAD);
    await within(next.waitForIdle(), 'the turn');
    expect(runs).toEqual(BOTH);
  });

  it('keeps an answer that no tool acted on, for its message sent again', async () => {
    const storage = make();
    const { open, runs } = twoHolds();
    let abort: Promise<unknown> | undefined;
    const harness: AgentHarness = open(
      writing(storage, async (key) => {
        if (key.endsWith(':held:call_a') && (await storage.get<object>(key)) !== null) {
          const record = await storage.get<{
            resolution?: unknown;
          }>(key);
          if (record?.resolution) {
            abort ??= harness.abort(THREAD);
            await Bun.sleep(5);
          }
        }
      }),
      LIVE,
    );
    await asks(harness);
    await ignore(harness.execute(allow('a'), THREAD));
    assert(abort);
    await within(abort, 'the abort');
    await settle();
    expect(runs).toEqual([]);

    await harness.execute('go', as('start'));
    // Where the abort takes the turn off the record, a new one asks anew.
    await untilOpen(
      harness,
      kind === 'swapGuarded'
        ? BOTH
        : [
            'b',
          ],
    );
    await harness.execute(kind === 'swapGuarded' ? ALLOW_BOTH : allow('b'), THREAD);
    await within(harness.waitForIdle(), 'the turn');
    expect(runs).toEqual(BOTH);
  });

  it.each([
    {
      ends: 'has ended',
      isDead: false,
    },
    {
      ends: 'was cut off with its host',
      isDead: true,
    },
  ])('never runs a durable tool again that had begun when the abort came, and $ends', async ({
    isDead,
  }) => {
    const storage = make();
    const [begun, ended] = [
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
    ];
    const { open, runs } = twoHolds(
      () => {
        begun.resolve();
        return ended.promise;
      },
      undefined,
      {
        durable: true,
      },
    );
    const first = open(storage, LIVE);
    await asks(first);
    await first.execute(allow('a'), THREAD);
    await within(begun.promise, 'the tool');
    const abort = first.abort(THREAD);
    await settle();
    const left = await leftIn(storage, make);
    ended.resolve();
    await within(abort, 'the abort');
    await settle();

    const next = isDead ? open(left, LIVE) : first;
    await next.execute('go', as('start'));
    if (kind === 'swapGuarded') {
      // A new turn, whose calls are its own.
      await untilOpen(next, BOTH);
    } else {
      await untilOpen(
        next,
        isDead
          ? BOTH
          : [
              'b',
            ],
      );
    }
    const reasons = (await next.pending(THREAD)).map(({ reason }) => reason);
    expect(reasons.includes('outcome')).toBe(isDead && kind !== 'swapGuarded');
    expect(runs).toEqual([
      'a',
    ]);
    await ignore(next.abort(THREAD));
  });
});
