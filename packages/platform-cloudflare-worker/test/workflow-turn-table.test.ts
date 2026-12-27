// The state table of specs/25-platform-packages § Cloudflare Workflows: every state the
// thread's record can be in when an instance looks at it, and what the instance does then.
// Each row runs over D1 and over a Durable Object, which guard a write differently.

import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import assert from 'node:assert';
import type { AgentHarness, StoredTurn } from '@noetic-tools/core';
import { messagesThat } from '../../core/test/_helpers';
import type { TurnOutcome } from '../src/workflow-turn';
import { DAY, fakeInstance, HOUR } from './_helpers';
import type { Flow, Person, World } from './_people';
import {
  asleep,
  environmentOf,
  expectOwnOptions,
  optionsOf,
  start,
  storages,
  THREAD,
  wake,
  worker,
  world,
} from './_people';

//#region Fixtures

const MINUTE = 6e4;
const GRACE = 10 * MINUTE;
const LONGEST_LOOK = 2 * HOUR;
const GONE = {
  text: '',
  gone: true,
};
const answer = (person: Person): TurnOutcome => ({
  text: `for ${person}`,
});

/** What a turn on record looks like that was cut mid-run, or is stuck. */
const CUT = {
  parked: undefined,
};
const STUCK = {
  parked: undefined,
  stuck: {
    path: 'flow/plan',
    from: '1',
    to: '2',
  },
};
const NO_DEADLINE = {
  parked: {},
};

type RecordedTurn = Record<string, unknown>;

/** Sets fields of the turn on record. A field set to undefined goes. */
async function patchTurn(w: World, fields: RecordedTurn): Promise<void> {
  const record = await w.storage().get<{
    turn?: RecordedTurn;
  }>('session:t');
  assert(record?.turn);
  await w.storage().set('session:t', {
    ...record,
    turn: {
      ...record.turn,
      ...fields,
    },
  });
}

/** The lease of a Worker that is running the thread's turn, or died running it. */
const holdLease = (w: World, ms: number): Promise<void> =>
  w.storage().set('turn-lease:t', {
    term: 99,
    holder: 'another-worker',
    heldUntil: w.clock.t + ms,
  });

/** Lets the time the instance sleeps go by. */
function nextLook(w: World, flow: Flow): Promise<TurnOutcome | 'asleep'> {
  w.clock.t += Number(flow.instance.waits.at(-1)?.timeout);
  return wake(flow);
}

/** Lets time go by until the instance ends, or `ms` have passed. */
async function lookFor(
  w: World,
  flow: Flow,
  ms: number,
): Promise<{
  last: TurnOutcome | 'asleep';
  after: number;
}> {
  const from = w.clock.t;
  let last: TurnOutcome | 'asleep' = 'asleep';
  while (last === 'asleep' && w.clock.t - from < ms) {
    last = await nextLook(w, flow);
  }
  return {
    last,
    after: w.clock.t - from,
  };
}

/** How long each sleep of the instance was to be, in minutes. */
const looks = ({ instance }: Flow): number[] =>
  instance.waits.map(({ timeout }) => Number(timeout) / MINUTE);

const tick = (ms = 20): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function modelAskedFor(w: World, person: Person, times = 1): Promise<void> {
  for (let i = 0; w.seen.filter(({ asked }) => asked === person).length < times; i += 1) {
    assert(i < 2e3, `the model was never asked for ${person}`);
    await tick(1);
  }
}

/** Holds the model's replies for a person back until the returned function is called. */
function hold(w: World, person: Person): () => void {
  const reply = Promise.withResolvers<void>();
  w.held.set(person, reply.promise);
  return () => {
    w.held.delete(person);
    reply.resolve();
  };
}

const outcomeOf = ({ outcome }: Flow): Promise<unknown> =>
  outcome.catch((error: unknown) => String(error));

const opened: AgentHarness[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((harness) => harness.close()));
});

/** A Worker, closed after the test, that waits this long for a lease another one holds. */
function open(w: World, waitMs?: number): AgentHarness {
  const harness = worker(w, {
    // As a host builds them: the options of the person whose turn it is.
    turnOptions: ({ messageIds }: StoredTurn) =>
      optionsOf(messageIds[0] === 'm-alice' ? 'alice' : 'bob'),
    environment: environmentOf(w.storage(), waitMs),
  });
  opened.push(harness);
  return harness;
}

const runsOf = (w: World, person: Person): number =>
  w.runs.filter((run) => run.asked === person).length;

async function decide(harness: AgentHarness, action: 'continue' | 'abandon'): Promise<void> {
  await harness.execute(
    {
      type: 'noetic:decision',
      action,
    },
    THREAD,
  );
  await harness.waitForIdle();
}

//#endregion

for (const [storageName, storage] of Object.entries(storages)) {
  /** A thread, two Workers on it, and a way to start a person's instance in one of them. */
  function scene(...approvedAhead: Person[]) {
    const w = world(storage);
    for (const person of approvedAhead) {
      w.approvedAhead.add(person);
    }
    const one = open(w, 0);
    const two = open(w, 0);
    const startIn = (
      harness: AgentHarness,
      person: Person,
      over?: Partial<Parameters<typeof start>[2]>,
    ): Flow =>
      start(w, person, {
        harness,
        ...over,
      });
    return {
      w,
      one,
      two,
      startIn,
    };
  }

  async function parkedAlice() {
    const it = scene('bob');
    const alice = it.startIn(it.one, 'alice');
    await asleep(alice, 1);
    return {
      ...it,
      alice,
    };
  }

  /** Alice's turn is parked and Bob's message is kept behind it, both instances asleep. */
  async function bobBehindAlice(deliveryMode?: 'between-rounds') {
    const it = await parkedAlice();
    const bob = it.startIn(it.two, 'bob', {
      deliveryMode,
    });
    await asleep(bob, 1);
    return {
      ...it,
      bob,
      wakes: spyOn(it.two, 'wake'),
    };
  }

  describe(`the message's own turn, over ${storageName}`, () => {
    it('running in another Worker: looks again until that Worker is done with it', async () => {
      const { w, alice } = await parkedAlice();
      await patchTurn(w, CUT);
      await holdLease(w, 5 * MINUTE);
      w.approvals.add('alice');
      expect(await wake(alice)).toBe('asleep');
      expect(w.runs).toHaveLength(1);
      const { last, after } = await lookFor(w, alice, HOUR);
      expect(last).toEqual(answer('alice'));
      expect(after).toBeLessThanOrEqual(10 * MINUTE);
      expectOwnOptions(w.seen);
    });

    it('parked: sleeps until its deadline, and a wake event runs it', async () => {
      const { w, alice } = await parkedAlice();
      expect(looks(alice)).toEqual([
        DAY / MINUTE,
      ]);
      w.approvals.add('alice');
      expect(await wake(alice)).toEqual(answer('alice'));
      expectOwnOptions(w.seen);
    });

    it('woken by the host: waits for its answer here, and reads one given elsewhere', async () => {
      for (const isHere of [
        true,
        false,
      ]) {
        const { w, one, two, alice } = await parkedAlice();
        w.approvals.add('alice');
        const letGo = hold(w, 'alice');
        const host = isHere ? one : two;
        await host.wake(THREAD);
        await modelAskedFor(w, 'alice', 2);
        const woken = isHere ? wake(alice) : undefined;
        await tick();
        letGo();
        await host.waitForIdle();
        expect(await (woken ?? wake(alice))).toEqual(answer('alice'));
        expect(runsOf(w, 'alice')).toBe(2);
      }
    });

    it('stopped after a failure: the retried step runs it again', async () => {
      const { w, one, startIn } = scene('alice');
      w.failing.add('alice');
      expect(await outcomeOf(startIn(one, 'alice'))).toContain('failed for alice');
      expect((await one.getStoredThread('t'))?.turn?.stopped).toBe(true);
      w.failing.clear();
      expect(await startIn(one, 'alice').outcome).toEqual(answer('alice'));
    });

    for (const isAnotherThere of [
      true,
      false,
    ]) {
      it(`off the record, ${isAnotherThere ? 'which another message made anew' : 'as is its thread'}: gone`, async () => {
        const { w, one, alice, startIn } = await parkedAlice();
        await one.forget(THREAD);
        if (isAnotherThere) {
          expect(await startIn(one, 'bob').outcome).toEqual(answer('bob'));
        }
        expect(await wake(alice)).toEqual(GONE);
        expect(runsOf(w, 'alice')).toBe(1);
      });
    }

    it('given up by the version before this one, which did not say so: gone', async () => {
      const { w, one, startIn } = scene();
      // What that version left of a turn that parked, for the instance, and was then aborted.
      await w.storage().set('session:t', {
        term: 1,
        items: [],
        usage: {
          inputTokens: 0,
          outputTokens: 0,
        },
        executions: [
          'd39c419f-46d6-4036-8966-a26ce24708a5',
        ],
      });
      const instance = fakeInstance();
      instance.done.set('turn-0', {
        text: '',
        parked: {
          wakeAt: w.clock.t + DAY,
        },
      });
      const alice = startIn(one, 'alice', {
        instance,
      });
      await asleep(alice, 1);
      expect(await wake(alice)).toEqual(GONE);
      expect(w.runs).toEqual([]);
    });
  });

  describe(`a message that was given up, over ${storageName}`, () => {
    it('is a steer that the host dropped with `keptSteers`', async () => {
      const { w, one, two, alice, bob } = await bobBehindAlice('between-rounds');
      w.approvals.add('alice');
      await one.wake({
        ...THREAD,
        options: {
          ...optionsOf('alice'),
          keptSteers: 'drop',
        },
      });
      expect(await wake(alice)).toEqual(answer('alice'));
      expect(await messagesThat(two, 'dropped')).toEqual([
        'm-bob',
      ]);
      expect((await lookFor(w, bob, HOUR)).last).toEqual(GONE);
      expect(runsOf(w, 'bob')).toBe(0);
    });

    it('is one aborted as its turn runs: the retried step does not run it again', async () => {
      const { w, one, startIn } = scene('alice');
      const letGo = hold(w, 'alice');
      const alice = startIn(one, 'alice', {
        attempts: 6,
      });
      await modelAskedFor(w, 'alice');
      const aborted = one.abort(THREAD);
      letGo();
      await aborted;
      expect(await alice.outcome).toEqual(GONE);
      await one.waitForIdle();
      expect(runsOf(w, 'alice')).toBe(1);
    });

    it('is one whose parked turn an interrupt replaced: its instance leaves the new one alone', async () => {
      const { w, one, two, startIn } = scene();
      const alice = startIn(one, 'alice');
      await asleep(alice, 1);
      const bob = startIn(two, 'bob', {
        deliveryMode: 'interrupt',
      });
      await asleep(bob, 1);
      w.approvals.add('bob');
      expect(await wake(alice)).toEqual(GONE);
      expect(runsOf(w, 'bob')).toBe(1);
      expect(await wake(bob)).toEqual(answer('bob'));
      expect(
        w.runs.filter(({ asked }) => asked === 'bob').map(({ resourceId }) => resourceId),
      ).toEqual([
        'bob',
        'bob',
      ]);
      expectOwnOptions(w.seen);
    });

    it('is one whose failed turn was aborted in another Worker', async () => {
      const { w, one, two, startIn } = scene('alice', 'bob');
      w.failing.add('alice');
      const alice = startIn(one, 'alice', {
        attempts: 6,
        between: async () => {
          w.failing.clear();
          await two.abort(THREAD);
        },
      });
      expect(await alice.outcome).toEqual(GONE);
      expect(runsOf(w, 'alice')).toBe(1);
      // Nor is it owed a run once another message has replaced the turn.
      expect(await startIn(two, 'bob').outcome).toEqual(answer('bob'));
      expect(await messagesThat(two, 'retry')).toEqual([]);
    });

    it('is one aborted by a Worker that waits to run it too: its turn does not park after that', async () => {
      const { w, one, startIn } = scene();
      const letGo = hold(w, 'alice');
      const alice = startIn(one, 'alice');
      await modelAskedFor(w, 'alice');
      const other = open(w);
      startIn(other, 'alice');
      await tick();
      await other.abort(THREAD);
      letGo();
      expect(await alice.outcome).toEqual(GONE);
      expect((await other.getStoredThread('t'))?.turn?.parked).toBeUndefined();
    });

    it('does not run when its retry waited for the lease, unless the host sends it again', async () => {
      const { w, startIn } = scene('alice');
      hold(w, 'alice');
      startIn(worker(w), 'alice');
      await modelAskedFor(w, 'alice');
      // That Worker is dead, and its lease has a while to run.
      w.held.clear();
      const waiting = open(w);
      const other = open(w);
      const alice = startIn(waiting, 'alice');
      startIn(other, 'alice');
      await tick();
      await other.abort(THREAD);
      w.clock.t += MINUTE;
      expect(await alice.outcome).toEqual(GONE);
      await waiting.waitForIdle();
      expect(runsOf(w, 'alice')).toBe(1);
      await other.execute('alice', {
        ...optionsOf('alice'),
        ...THREAD,
        messageId: 'm-alice',
      });
      await other.waitForIdle();
      expect(runsOf(w, 'alice')).toBe(2);
    });
  });

  describe(`a message that found the lease taken, over ${storageName}`, () => {
    it('is delivered once the other Worker is done, however long that takes', async () => {
      const { w, one, startIn } = scene('bob');
      await holdLease(w, HOUR);
      const bob = startIn(one, 'bob');
      await asleep(bob, 1);
      expect(runsOf(w, 'bob')).toBe(0);
      const { last, after } = await lookFor(w, bob, DAY);
      expect(last).toEqual(answer('bob'));
      expect(after).toBeLessThanOrEqual(3 * HOUR);
    });

    it('leaves alone the turn that was sent since, though it is an `interrupt`', async () => {
      const { w, one, two, startIn } = scene('alice');
      await holdLease(w, MINUTE);
      const alice = startIn(one, 'alice', {
        deliveryMode: 'interrupt',
      });
      await asleep(alice, 1);
      w.clock.t += MINUTE;
      const bob = startIn(two, 'bob');
      await asleep(bob, 1);
      expect(await wake(alice)).toBe('asleep');
      w.approvals.add('bob');
      expect(await wake(bob)).toEqual(answer('bob'));
      expect((await lookFor(w, alice, HOUR)).last).toEqual(answer('alice'));
    });
  });

  describe(`a turn that lost the thread to the next message, over ${storageName}`, () => {
    it('is retried after its model failed once', async () => {
      const { w, one, startIn } = scene('alice', 'bob');
      w.failing.add('alice');
      const letGo = hold(w, 'alice');
      const alice = startIn(one, 'alice', {
        attempts: 6,
        // Ten seconds go by before the first retry. Bob's turn is over long before.
        between: async () => {
          w.failing.clear();
          expect(await bob.outcome).toEqual(answer('bob'));
        },
      });
      await modelAskedFor(w, 'alice');
      const bob = startIn(one, 'bob');
      await tick();
      letGo();
      expect(await alice.outcome).toEqual(answer('alice'));
      expect(runsOf(w, 'alice')).toBe(2);
      expectOwnOptions(w.seen);
    });
  });

  describe(`a turn that two messages share, over ${storageName}`, () => {
    /** Bob's and Carol's messages are queued while Alice's turn runs, so the turn after it takes both. */
    async function sharedTurn(...approvedAhead: Person[]) {
      const it = scene('alice', ...approvedAhead);
      const { w, one, startIn } = it;
      const letGo = hold(w, 'alice');
      const alice = startIn(one, 'alice');
      await modelAskedFor(w, 'alice');
      const bob = startIn(one, 'bob');
      await tick();
      const carol = startIn(one, 'carol', {
        attempts: 6,
      });
      await tick();
      return {
        ...it,
        bob,
        carol,
        begin: async (): Promise<void> => {
          letGo();
          expect(await alice.outcome).toEqual(answer('alice'));
        },
      };
    }

    /** It failed, and Bob's instance has given up on it. */
    async function failedTurn() {
      const it = await sharedTurn('carol');
      it.w.failing.add('carol');
      await it.begin();
      expect(await outcomeOf(it.bob)).toContain('failed for carol');
      await asleep(it.carol, 1);
      return {
        ...it,
        before: it.w.runs.length,
      };
    }

    it('gives both its answer, and only the first one wakes it', async () => {
      const { w, one, bob, carol, begin } = await sharedTurn();
      await begin();
      await asleep(bob, 1);
      await asleep(carol, 1);
      w.approvals.add('carol');
      const wakes = spyOn(one, 'wake');
      expect(await wake(carol)).toBe('asleep');
      expect(wakes).not.toHaveBeenCalled();
      expect(await wake(bob)).toEqual(answer('carol'));
      expect(await wake(carol)).toEqual(answer('carol'));
      expect(w.seen.at(-1)?.tools).toEqual([
        'tool_of_bob',
      ]);
    });

    it('runs again after a failure with none of the options of the later one', async () => {
      const { w, carol, before } = await failedTurn();
      w.failing.clear();
      expect((await lookFor(w, carol, DAY)).last).toEqual(answer('carol'));
      expect(w.runs.slice(before)).toMatchObject([
        {
          resourceId: 'bob',
          state: {
            owner: 'bob',
          },
        },
      ]);
      expect(w.seen.at(-1)?.tools).not.toContain('tool_of_carol');
    });

    it('fails the later one too when it keeps failing', async () => {
      const { w, carol, before } = await failedTurn();
      await lookFor(w, carol, DAY).catch(() => undefined);
      expect(await outcomeOf(carol)).toContain('failed for carol');
      expect(w.runs.length - before).toBe(6);
    });
  });

  describe(`a message behind another turn, over ${storageName}`, () => {
    it('that runs, slowly but alive: waits for it, and runs neither twice', async () => {
      const { w, bob } = await bobBehindAlice();
      await patchTurn(w, CUT);
      await holdLease(w, HOUR);
      expect((await lookFor(w, bob, 40 * MINUTE)).last).toBe('asleep');
      expect(w.seen).toHaveLength(1);
    });

    it('that is parked with a deadline: leaves it alone until ten minutes past it', async () => {
      const { w, two, bob, wakes } = await bobBehindAlice();
      const executionId = (await two.getStoredThread('t'))?.turn?.executionId;
      const deadline = w.clock.t + DAY;
      let wokenAt = 0;
      let last: TurnOutcome | 'asleep' = 'asleep';
      while (last === 'asleep' && w.clock.t < deadline + DAY) {
        last = await nextLook(w, bob);
        wokenAt ||= wakes.mock.calls.length > 0 ? w.clock.t : 0;
      }
      expect(last).toEqual(answer('bob'));
      expect(wokenAt).toBeGreaterThanOrEqual(deadline + GRACE);
      expect(wokenAt).toBeLessThanOrEqual(deadline + GRACE + LONGEST_LOOK / 8);
      // By name, and with none of Bob's options.
      expect(wakes.mock.calls).toEqual([
        [
          {
            ...THREAD,
            executionId,
          },
        ],
      ]);
      expectOwnOptions(w.seen);
      expect(w.seen.findLast(({ asked }) => asked === 'alice')?.tools).toEqual([
        'tool_of_alice',
      ]);
    });

    it('that is parked with no deadline: waits for whoever can answer it, two hours at most between looks', async () => {
      const { w, alice, bob, wakes } = await bobBehindAlice();
      await patchTurn(w, NO_DEADLINE);
      expect((await lookFor(w, bob, 30 * DAY)).last).toBe('asleep');
      expect(wakes).not.toHaveBeenCalled();
      expect(looks(bob).slice(0, 11).join(' ')).toBe('1 1 2 4 8 16 32 64 120 120 120');
      w.approvals.add('alice');
      expect(await wake(alice)).toEqual(answer('alice'));
      const { last, after } = await lookFor(w, bob, DAY);
      expect(last).toEqual(answer('bob'));
      expect(after).toBeLessThanOrEqual(LONGEST_LOOK + MINUTE);
    });

    for (const parked of [
      {},
      {
        until: Date.UTC(2100, 0),
      },
    ]) {
      it(`that is parked and was answered by a Worker that died, ${parked.until ? 'long before its deadline' : 'with no deadline'}: wakes it after ten minutes`, async () => {
        const { w, bob, wakes } = await bobBehindAlice();
        await patchTurn(w, {
          parked,
        });
        await lookFor(w, bob, DAY);
        expect(wakes).not.toHaveBeenCalled();
        // Alice's own instance is gone too: nothing else brings her turn back.
        w.approvals.add('alice');
        await patchTurn(w, {
          answerReady: true,
        });
        expect(await wake(bob)).toBe('asleep');
        w.clock.t += GRACE - MINUTE;
        // The Worker that has the answer may still be at it.
        expect(await wake(bob)).toBe('asleep');
        expect(wakes).not.toHaveBeenCalled();
        const { last, after } = await lookFor(w, bob, DAY);
        expect(last).toEqual(answer('bob'));
        expect(after).toBeLessThanOrEqual(2 * LONGEST_LOOK);
        expect(wakes.mock.calls[0]?.[0]?.options).toBeUndefined();
        expect(runsOf(w, 'alice')).toBe(2);
        expect(runsOf(w, 'bob')).toBe(1);
        expectOwnOptions(w.seen);
      });
    }

    for (const parked of [
      {},
      {
        until: Date.UTC(2100, 0),
      },
    ]) {
      it(`that ran as it looked and parks since, ${parked.until ? 'long before its deadline' : 'with no deadline'}: does not wake it`, async () => {
        const { w, bob, wakes } = await bobBehindAlice();
        await patchTurn(w, CUT);
        await holdLease(w, HOUR);
        await lookFor(w, bob, 5 * MINUTE);
        await patchTurn(w, {
          parked,
        });
        await w.storage().delete('turn-lease:t');
        await lookFor(w, bob, DAY);
        expect(wakes).not.toHaveBeenCalled();
        expect(runsOf(w, 'alice')).toBe(1);
      });
    }

    it('that ran as it looked, then parked and was answered: gives that its own ten minutes', async () => {
      const { w, bob, wakes } = await bobBehindAlice();
      await patchTurn(w, CUT);
      expect(await wake(bob)).toBe('asleep');
      w.approvals.add('alice');
      await patchTurn(w, {
        parked: {},
        answerReady: true,
      });
      w.clock.t += GRACE + MINUTE;
      expect(await wake(bob)).toBe('asleep');
      w.clock.t += GRACE - MINUTE;
      expect(await wake(bob)).toBe('asleep');
      expect(wakes).not.toHaveBeenCalled();
      expect((await lookFor(w, bob, DAY)).last).toEqual(answer('bob'));
      expect(wakes).toHaveBeenCalledTimes(1);
    });

    for (const { what, parked, reason } of [
      {
        what: 'that failed',
        parked: undefined,
        reason: 'failed for alice',
      },
      // The host that aborted it died before it took the turn off the record.
      {
        what: 'that was aborted as it was parked with no deadline',
        parked: {},
        reason: 'aborted',
      },
      {
        what: 'that was aborted as it was parked long before its deadline',
        parked: {
          until: Date.UTC(2100, 0),
        },
        reason: 'aborted',
      },
    ]) {
      it(`${what}: delivers its own message once that turn had its ten minutes`, async () => {
        const { w, bob, wakes } = await bobBehindAlice();
        await patchTurn(w, {
          parked,
          stopped: {
            at: w.clock.t,
            reason,
          },
        });
        const { last, after } = await lookFor(w, bob, DAY);
        expect(last).toEqual(answer('bob'));
        expect(after).toBeGreaterThanOrEqual(GRACE);
        expect(after).toBeLessThanOrEqual(HOUR);
        // Alice's turn is not run again, least of all with Bob's options.
        expect(wakes).not.toHaveBeenCalled();
        expect(runsOf(w, 'alice')).toBe(1);
        expect(runsOf(w, 'bob')).toBe(1);
        expectOwnOptions(w.seen);
      });
    }

    it('that a crash cut mid-run after a wake: wakes it, with none of its own options', async () => {
      const { w, two, alice, bob, wakes } = await bobBehindAlice();
      opened.splice(0, 1);
      w.approvals.add('alice');
      hold(w, 'alice');
      alice.instance.send();
      await modelAskedFor(w, 'alice', 2);
      expect((await two.getStoredThread('t'))?.turn?.parked).toBeUndefined();
      // That Worker is dead from here on: it never hears from the model, nor renews its lease.
      w.held.clear();
      const { last, after } = await lookFor(w, bob, DAY);
      expect(last).toEqual(answer('bob'));
      expect(after).toBeLessThanOrEqual(HOUR);
      expect(wakes.mock.calls[0]?.[0]?.options).toBeUndefined();
      expect(runsOf(w, 'bob')).toBe(1);
      expectOwnOptions(w.seen);
    });

    for (const action of [
      'continue',
      'abandon',
    ] as const) {
      it(`that is stuck: waits for the host, as does the turn's own message, until it decides to ${action} it`, async () => {
        const { w, one, alice, bob } = await bobBehindAlice();
        await patchTurn(w, STUCK);
        expect((await lookFor(w, bob, 3 * DAY)).last).toBe('asleep');
        expect((await lookFor(w, alice, DAY)).last).toBe('asleep');
        expect(w.runs).toHaveLength(1);
        expect(await one.listStuckRuns()).toHaveLength(1);
        w.approvals.add('alice');
        await decide(one, action);
        const { last, after } = await lookFor(w, bob, DAY);
        expect(last).toEqual(answer('bob'));
        expect(after).toBeLessThanOrEqual(LONGEST_LOOK + MINUTE);
        expect((await lookFor(w, alice, DAY)).last).toEqual(
          action === 'continue' ? answer('alice') : GONE,
        );
      });
    }

    it('sleeps no longer for being woken by events', async () => {
      const { bob } = await bobBehindAlice();
      for (let i = 0; i < 8; i += 1) {
        expect(await wake(bob)).toBe('asleep');
      }
      expect(looks(bob).join(' ')).toBe('1 1 1 1 1 1 1 1 1');
    });

    it('that replaced the one it saw first: gives that one its own ten minutes', async () => {
      const { w, bob, wakes } = await bobBehindAlice();
      await patchTurn(w, CUT);
      expect(await wake(bob)).toBe('asleep');
      w.clock.t += GRACE - MINUTE;
      await patchTurn(w, {
        executionId: 'the-next-turn',
      });
      w.clock.t += 2 * MINUTE;
      expect(await wake(bob)).toBe('asleep');
      expect(wakes).not.toHaveBeenCalled();
      w.clock.t += GRACE;
      await wake(bob);
      expect(wakes).toHaveBeenCalledTimes(1);
    });

    it('that is due again and again: does not look at it each time after a long wait', async () => {
      const { w, bob } = await bobBehindAlice();
      await patchTurn(w, NO_DEADLINE);
      await lookFor(w, bob, DAY);
      await patchTurn(w, {
        parked: {
          until: w.clock.t - GRACE + 2 * MINUTE,
        },
      });
      expect(await wake(bob)).toBe('asleep');
      expect(looks(bob).at(-1)).toBe(LONGEST_LOOK / 8 / MINUTE);
    });

    it('that runs in the same Worker for long: does not hold its step until it ends', async () => {
      const { w, one, alice, startIn } = await parkedAlice();
      const bob = startIn(one, 'bob');
      await asleep(bob, 1);
      w.approvals.add('alice');
      const letGo = hold(w, 'alice');
      alice.instance.send();
      await modelAskedFor(w, 'alice', 2);
      expect(await wake(bob)).toBe('asleep');
      w.clock.t += GRACE + MINUTE;
      expect(await wake(bob)).toBe('asleep');
      letGo();
    });
  });
}

describe('a harness without durable storage', () => {
  it('runs the turn once, however often Workflows would retry its step', async () => {
    const w = world();
    w.approvedAhead.add('alice');
    const alice = start(w, 'alice', {
      harness: worker(w, {
        environment: undefined,
      }),
      attempts: 5,
    });
    expect(await outcomeOf(alice)).toContain('durable storage');
    expect(w.seen).toHaveLength(1);
  });
});
