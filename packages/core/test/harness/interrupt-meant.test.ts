/**
 * An `interrupt` stops the turn that the thread has as it is sent, and no other. Should that be over
 * once the `interrupt` can begin, and another turn be on record, it waits for that one as any
 * message does (spec 08 § Delivery Modes, spec 23a § New or a copy).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { ContextData, DeliveryMode, StorageAdapter } from '@noetic-tools/types';
import { z } from 'zod';
import { runCode } from '../../src/builders/step-builders';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { leaseKey } from '../../src/runtime/durable/turn-lease';
import type { Flow } from './_senders';
import { allow, closeAll, harnesses, RECORD, sees, told, World } from './_senders';
import { gated, THREAD } from './_worker';

//#region Helpers

const LeaseSchema = z.object({
  heldUntil: z.number(),
});

/** `storage` for a host that gets no lease until it `goOn`. */
function lateHost(storage: StorageAdapter): {
  storage: StorageAdapter;
  goOn: () => void;
} {
  const { promise, resolve } = Promise.withResolvers<void>();
  return {
    storage: gated(storage, (key) => (key === leaseKey(THREAD.threadId) ? promise : undefined)),
    goOn: resolve,
  };
}

/** `storage` for a host that, from `close` until it `goOn`, takes no lease, and can hand its own back. */
function heldBack(storage: StorageAdapter): {
  storage: StorageAdapter;
  close: () => void;
  goOn: () => void;
} {
  const { promise, resolve } = Promise.withResolvers<void>();
  let isClosed = false;
  return {
    storage: gated(storage, (key, next) => {
      const isTaking =
        key === leaseKey(THREAD.threadId) && LeaseSchema.safeParse(next).data?.heldUntil;
      return isClosed && isTaking ? promise : undefined;
    }),
    close: () => {
      isClosed = true;
    },
    goOn: resolve,
  };
}

const isParked = async (world: World): Promise<boolean> =>
  (await world.record()).turn?.parked !== undefined;

async function statuses(harness: AgentHarness): Promise<Record<string, string>> {
  const { turn, messages = [] } = (await harness.getStoredThread(THREAD.threadId)) ?? {};
  return Object.fromEntries([
    ...messages.map(({ id, status }) => [
      id,
      status,
    ]),
    ...(turn?.messageIds ?? []).map((id) => [
      id,
      'on record',
    ]),
  ]);
}

/** Every host of the thread looks for what is left to run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    for (const harness of harnesses) {
      await harness.wake(THREAD).catch(() => undefined);
      await harness.waitForIdle();
    }
  }
}

async function approve(harness: AgentHarness, who: string): Promise<void> {
  const [held] = await harness.pending(THREAD);
  assert(held);
  await harness.execute(allow(held), {
    ...THREAD,
    resourceId: who,
  });
}

/**
 * A host for which storage fails each write of the thread's record until it is mended, or the read
 * that asks which turn there is: the second one, after what the thread has spent.
 */
function failing(
  world: World,
  storage: StorageAdapter,
  fails: 'read' | 'write' | undefined,
): {
  here: AgentHarness;
  mend: () => void;
} {
  let isBroken = true;
  let reads = 0;
  const here = world.open({
    ...gated(storage, (key, next) => {
      if (isBroken && key === RECORD && fails === 'write' && next !== undefined) {
        throw new Error('disk');
      }
    }),
    get: async (key) => {
      reads += key === RECORD ? 1 : 0;
      if (key === RECORD && fails === 'read' && reads === 2) {
        throw new Error('disk');
      }
      return storage.get(key);
    },
  });
  return {
    here,
    mend: () => {
      isBroken = false;
    },
  };
}

const INTERRUPT = {
  deliveryMode: 'interrupt',
} as const satisfies {
  deliveryMode: DeliveryMode;
};

/**
 * The turn of `first` runs on `there` with Alice's question behind it. An interrupt for that turn comes
 * to `here`, which gets to it only once Alice's turn is parked.
 */
async function interruptTooLate(
  world: World,
  who: string,
  first = 'carol',
): Promise<{
  here: AgentHarness;
  there: AgentHarness;
  goOn: () => void;
}> {
  const { storage } = world;
  assert(storage);
  const late = lateHost(storage);
  const there = world.open();
  const here = world.open(late.storage);
  world.held = 'first-1';
  await world.send(there, first, 'first-1');
  await sees(() => world.ran.length === 1, 'the first turn asks the model');
  await world.send(there, 'alice', 'asks-1');
  await world.send(here, who, 'stop-1', INTERRUPT);
  world.release();
  await sees(() => isParked(world), 'her turn is parked');
  return {
    here,
    there,
    goOn: late.goOn,
  };
}

/** The agent, whose first turn with Bob's question fails once it has an answer. */
function failingOnce(): (agent: Flow) => Flow {
  let hasFailed = false;
  return (agent) =>
    runCode<ContextData, string, string>({
      id: 'fails-once',
      execute: async (input, ctx) => {
        const text = await ctx.harness.run(agent, input, ctx);
        if (text === 're asks-0' && !hasFailed) {
          hasFailed = true;
          throw new Error('bad');
        }
        return text;
      },
    });
}

/**
 * Bob's interrupt is parked `there`, with Alice's question behind it. `here` is to resume his turn, and
 * waits for the thread as the interrupt comes again. The turn then fails `there`, and hers begins and
 * parks before `here` has the thread.
 */
async function copyAsItsTurnFails(world: World): Promise<{
  here: AgentHarness;
  there: AgentHarness;
}> {
  const { storage } = world;
  assert(storage);
  const late = heldBack(storage);
  late.close();
  const flowOf = failingOnce();
  const there = world.open(storage, flowOf);
  const here = world.open(late.storage, flowOf);
  await world.send(there, 'bob', 'asks-0', INTERRUPT);
  await sees(() => isParked(world), 'his turn is parked');
  await world.send(there, 'alice', 'asks-1');
  const woken = here.wake(THREAD);
  await sees(() => here.getStatus(THREAD).kind === 'generating', 'the wake waits for the thread');
  await world.send(here, 'bob', 'asks-0', INTERRUPT);
  await approve(there, 'bob');
  await sees(async () => {
    const { turn } = await world.record();
    return turn?.parked !== undefined && turn.messageIds.includes('asks-1');
  }, 'her turn is parked');
  late.goOn();
  await woken;
  await here.waitForIdle();
  return {
    here,
    there,
  };
}

afterEach(closeAll);

//#endregion

describe.each([
  'swap',
  'guarded',
] as const)('an interrupt whose turn is over when it can begin (%s)', (kind) => {
  it.each([
    {
      first: 'alice',
      who: 'alice',
    },
    {
      first: 'carol',
      who: 'alice',
    },
    {
      first: 'carol',
      who: 'bob',
    },
  ])('leaves the turn of alice that began since, sent by $who to stop that of $first, and runs after it', async ({
    first,
    who,
  }) => {
    const world = new World(kind);
    const { here, there, goOn } = await interruptTooLate(world, who, first);
    goOn();
    await here.waitForIdle();
    expect(await statuses(there)).toEqual({
      'first-1': 'answered',
      'asks-1': 'on record',
      'stop-1': 'waiting',
    });
    await approve(there, 'alice');
    await settle();
    expect(await statuses(there)).toEqual({
      'first-1': 'answered',
      'asks-1': 'answered',
      'stop-1': 'answered',
    });
    expect(world.calls).toEqual([
      'approved',
    ]);
    expect(world.turns()).toEqual([
      `${first}: first-1`,
      'alice: asks-1',
      `${who}: stop-1`,
    ]);
    expect((await here.getAgentResponse(THREAD)).text).toBe('re stop-1');
  });

  it('is not asked to stop that turn when it comes again, and another interrupt is', async () => {
    const world = new World(kind);
    const { here, there, goOn } = await interruptTooLate(world, 'bob');
    goOn();
    await here.waitForIdle();
    for (const harness of [
      here,
      there,
    ]) {
      await world.send(harness, 'bob', 'stop-1', INTERRUPT);
      await harness.waitForIdle();
    }
    expect((await statuses(there))['asks-1']).toBe('on record');
    await world.send(here, 'bob', 'stop-2', INTERRUPT);
    await settle();
    expect(await statuses(there)).toEqual({
      'first-1': 'answered',
      'asks-1': 'dropped',
      'stop-1': 'answered',
      'stop-2': 'answered',
    });
    expect(world.calls).toEqual([]);
    expect(world.turns()).toEqual([
      'carol: first-1',
      'alice: asks-1',
      'bob: stop-2',
      'bob: stop-1',
    ]);
  });

  it.each([
    'here',
    'there',
  ] as const)('waits while that turn hangs %s, and another interrupt stops it', async (where) => {
    const world = new World(kind);
    const hosts = await interruptTooLate(world, 'bob');
    hosts.goOn();
    await hosts.here.waitForIdle();
    const [held] = await hosts.there.pending(THREAD);
    assert(held);
    // The model does not answer once it has the result of the approved call.
    world.held = 'asks-1';
    const asked = world.server.rounds.length;
    await hosts[where].execute(allow(held), {
      ...THREAD,
      resourceId: 'alice',
    });
    await sees(() => world.server.rounds.length > asked, 'her turn asks the model');
    // The first one comes again: it is not meant for this turn.
    await world.send(hosts[where], 'bob', 'stop-1', INTERRUPT);
    await Bun.sleep(20);
    expect(hosts[where].getStatus(THREAD).kind).toBe('generating');
    expect(world.server.rounds.length).toBe(asked + 1);
    await world.send(hosts[where], 'bob', 'stop-2', INTERRUPT);
    await settle();
    expect(await statuses(hosts.there)).toEqual({
      'first-1': 'answered',
      'asks-1': 'dropped',
      'stop-1': 'answered',
      'stop-2': 'answered',
    });
    expect(world.calls).toEqual([
      'approved',
    ]);
    world.release();
  });

  it('is for the turn that it was sent for first when it comes again as it waits', async () => {
    const world = new World(kind);
    const { storage } = world;
    assert(storage);
    const late = lateHost(storage);
    const there = world.open();
    const here = world.open(late.storage);
    await world.send(here, 'bob', 'stop-1', INTERRUPT);
    await world.send(here, 'carol', 'stop-2', INTERRUPT);
    await world.send(there, 'alice', 'asks-1');
    await sees(() => isParked(world), 'her turn is parked');
    await world.send(here, 'bob', 'stop-1', INTERRUPT);
    late.goOn();
    await here.waitForIdle();
    expect((await statuses(there))['asks-1']).toBe('on record');
    await approve(there, 'alice');
    await settle();
    expect(await statuses(there)).toEqual({
      'asks-1': 'answered',
      'stop-1': 'answered',
      'stop-2': 'answered',
    });
    expect(world.calls).toEqual([
      'approved',
    ]);
  });

  it('stops nothing that begins later when its own turn was stopped and it comes again', async () => {
    const world = new World(kind);
    const { storage } = world;
    assert(storage);
    const late = heldBack(storage);
    const there = world.open();
    const here = world.open(late.storage);
    world.held = 'stop-1';
    await world.send(here, 'bob', 'stop-1', INTERRUPT);
    await sees(() => world.ran.length === 1, 'his turn asks the model');
    late.close();
    await world.send(here, 'carol', 'stop-2', INTERRUPT);
    await world.send(here, 'bob', 'stop-1', INTERRUPT);
    await world.send(there, 'alice', 'asks-1');
    await sees(() => isParked(world), 'her turn is parked');
    world.release();
    late.goOn();
    await here.waitForIdle();
    expect((await statuses(there))['asks-1']).toBe('on record');
    await approve(there, 'alice');
    await settle();
    expect(await statuses(there)).toEqual({
      'asks-1': 'answered',
      'stop-1': 'answered',
      'stop-2': 'answered',
    });
    expect(world.calls).toEqual([
      'approved',
    ]);
  });

  it('has stopped nothing when it comes again after the turn that it waits behind has parked once more', async () => {
    const world = new World(kind);
    const { storage } = world;
    assert(storage);
    const late = lateHost(storage);
    const there = world.open();
    const here = world.open(late.storage);
    await world.send(here, 'bob', 'stop-1', INTERRUPT);
    await world.send(there, 'alice', 'asks-1');
    await sees(() => isParked(world), 'her turn is parked');
    late.goOn();
    await here.waitForIdle();
    // The model asks for the call again, once it has this.
    await world.send(there, 'alice', 'asks-2', {
      deliveryMode: 'between-rounds',
    });
    await there.waitForIdle();
    await sees(() => isParked(world), 'her turn is parked again');
    await world.send(world.open(), 'bob', 'stop-1', INTERRUPT);
    await Promise.all(harnesses.map((harness) => harness.waitForIdle()));
    expect((await statuses(there))['asks-1']).toBe('on record');
    await approve(there, 'alice');
    await settle();
    expect(await statuses(there)).toMatchObject({
      'asks-1': 'answered',
      'stop-1': 'answered',
    });
  });

  it('stops the turn on record when it is sent as a start here is being aborted', async () => {
    const world = new World(kind);
    const { storage } = world;
    assert(storage);
    const late = lateHost(storage);
    const there = world.open();
    const here = world.open(late.storage);
    await world.send(here, 'carol', 'first-1');
    await sees(() => here.getStatus(THREAD).kind === 'generating', 'her turn is to open');
    await world.send(there, 'alice', 'asks-1');
    await sees(() => isParked(world), 'the turn of alice is parked');
    const aborted = here.abort(THREAD);
    expect(here.getStatus(THREAD).kind).toBe('aborting');
    await world.send(here, 'bob', 'stop-1', INTERRUPT);
    late.goOn();
    await aborted;
    await here.waitForIdle();
    expect(await statuses(there)).toMatchObject({
      'asks-1': 'dropped',
      'stop-1': 'answered',
    });
    expect(world.calls).toEqual([]);
  });

  describe('that comes again to a host that is to resume its turn, which then fails', () => {
    it('stops nothing that begins later, and has its answer behind that', async () => {
      const world = new World(kind);
      const { here, there } = await copyAsItsTurnFails(world);
      expect((await statuses(there))['asks-1']).toBe('on record');
      await approve(there, 'alice');
      await sees(async () => (await statuses(there))['asks-1'] === 'answered', 'she is answered');
      await here.wake(THREAD);
      await sees(() => isParked(world), 'his turn is parked');
      const answer = here.getAgentResponse(THREAD);
      await approve(here, 'bob');
      expect((await answer).text).toBe('re asks-0');
      await settle();
      expect(await statuses(there)).toEqual({
        'asks-0': 'answered',
        'asks-1': 'answered',
      });
    });

    it('leaves the turn there is to another interrupt', async () => {
      const world = new World(kind);
      const { here, there } = await copyAsItsTurnFails(world);
      await world.send(here, 'carol', 'stop-1', INTERRUPT);
      await here.waitForIdle();
      expect(await statuses(there)).toMatchObject({
        'asks-1': 'dropped',
        'stop-1': 'answered',
      });
    });
  });

  it('stops nothing that begins later when the thread had no turn', async () => {
    const world = new World(kind);
    assert(world.storage);
    const late = lateHost(world.storage);
    const there = world.open();
    const here = world.open(late.storage);
    await world.send(here, 'bob', 'stop-1', INTERRUPT);
    await world.send(there, 'alice', 'asks-1');
    await sees(() => isParked(world), 'her turn is parked');
    late.goOn();
    await here.waitForIdle();
    expect(await statuses(there)).toEqual({
      'asks-1': 'on record',
      'stop-1': 'waiting',
    });
    await approve(there, 'alice');
    await settle();
    expect(await statuses(there)).toEqual({
      'asks-1': 'answered',
      'stop-1': 'answered',
    });
  });

  it.each([
    {
      fails: undefined,
      isRestarted: false,
    },
    {
      fails: undefined,
      isRestarted: true,
    },
    {
      fails: 'write',
      isRestarted: false,
    },
    {
      fails: 'write',
      isRestarted: true,
    },
  ] as const)('stops its turn when that is there, whatever it runs as (%o)', async ({
    fails,
    isRestarted,
  }) => {
    const world = new World(kind);
    const { storage } = world;
    assert(storage);
    const there = world.open();
    await world.send(there, 'alice', 'asks-1');
    await there.waitForIdle();
    const late = lateHost(storage);
    const { here, mend } = failing(world, late.storage, fails);
    await here.execute('stop-1', {
      ...THREAD,
      ...INTERRUPT,
      resourceId: 'bob',
    });
    await Bun.sleep(5);
    mend();
    const { turn, ...record } = await world.record();
    assert(turn);
    // Storage has it that the interrupt gave the turn up, unless it refused that.
    expect(turn.sentAgain).toEqual(fails ? undefined : []);
    if (isRestarted) {
      await storage.set(RECORD, {
        ...record,
        turn: {
          ...turn,
          executionId: 'again',
        },
      });
    }
    late.goOn();
    await here.waitForIdle();
    expect(world.turns()).toEqual([
      'alice: asks-1',
      expect.stringContaining('bob: '),
    ]);
    expect((await statuses(here))['asks-1']).toBe('dropped');
  });

  it.each([
    {
      also: 'nothing',
      isMeant: true,
    },
    {
      also: 'a steer',
      isMeant: true,
    },
    {
      also: 'a message',
      isMeant: false,
    },
  ] as const)('knows the turn that opened here by its messages when another host began it with $also more', async ({
    also,
    isMeant,
  }) => {
    const world = new World(kind);
    const { storage } = world;
    assert(storage);
    const late = lateHost(storage);
    const there = world.open();
    const here = world.open(late.storage);
    world.held = 'first-1';
    await world.send(there, 'alice', 'first-1');
    await sees(() => world.ran.length === 1, 'the first turn asks the model');
    if (also === 'a message') {
      await world.send(there, 'alice', 'more-1');
    }
    await world.send(there, 'alice', 'asks-1');
    const lines = world.follow(there);
    await world.send(here, 'alice', 'asks-1');
    await world.send(here, 'alice', 'stop-1', INTERRUPT);
    world.release();
    await sees(() => isParked(world), 'the later turn is parked');
    if (also === 'a steer') {
      const { turn, ...record } = await world.record();
      await storage.set(RECORD, {
        ...record,
        turn: {
          ...turn,
          takenSteers: [
            'steer-1',
          ],
        },
      });
    }
    late.goOn();
    await here.waitForIdle();
    if (isMeant) {
      expect(await statuses(there)).toEqual({
        'first-1': 'answered',
        'asks-1': 'dropped',
        // A steer that the turn had taken goes with it.
        ...(also === 'a steer' && {
          'steer-1': 'dropped',
        }),
        'stop-1': 'answered',
      });
      return;
    }
    expect(await statuses(there)).toEqual({
      'first-1': 'answered',
      'more-1': 'on record',
      'asks-1': 'on record',
      'stop-1': 'waiting',
    });
    await approve(there, 'alice');
    await settle();
    expect(await statuses(there)).toEqual({
      'first-1': 'answered',
      'more-1': 'answered',
      'asks-1': 'answered',
      'stop-1': 'answered',
    });
    expect(lines).not.toContain('aborted');
    expect(world.calls).toEqual([
      'approved',
    ]);
  });

  it('leaves a message that the thread kept, whose turn opened here, to the host that began it', async () => {
    const world = new World(kind);
    const { storage } = world;
    assert(storage);
    await storage.set(RECORD, {
      items: [],
      steers: [
        {
          id: 'asks-1',
          input: 'asks-1',
          deliveryMode: 'next-turn',
          enqueuedAt: 1,
          resourceId: 'alice',
        },
      ],
    });
    const late = lateHost(storage);
    const there = world.open();
    const here = world.open(late.storage);
    await here.wake(THREAD);
    await sees(() => here.getStatus(THREAD).kind === 'generating', 'its turn opens here');
    await world.send(here, 'alice', 'stop-1', INTERRUPT);
    await there.wake(THREAD);
    await sees(() => isParked(world), 'its turn is parked');
    late.goOn();
    await here.waitForIdle();
    expect(await statuses(there)).toEqual({
      'asks-1': 'on record',
      'stop-1': 'waiting',
    });
    await approve(there, 'alice');
    await settle();
    expect(await statuses(there)).toEqual({
      'asks-1': 'answered',
      'stop-1': 'answered',
    });
  });

  it('leaves its turn alone once a message of that was sent again and began it anew', async () => {
    const world = new World(kind);
    const { storage } = world;
    assert(storage);
    await storage.set(RECORD, {
      items: [],
      turn: {
        executionId: 'failed',
        messageIds: [
          'asks-1',
        ],
        resourceId: 'alice',
        inputItems: [
          {
            type: 'message',
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: 'asks-1',
              },
            ],
          },
        ],
        stopped: {
          at: 1,
          reason: 'the model is down',
        },
      },
    });
    const late = lateHost(storage);
    const there = world.open();
    const here = world.open(late.storage);
    await world.send(here, 'bob', 'stop-1', INTERRUPT);
    await sees(
      async () => (await world.record()).turn?.sentAgain !== undefined,
      'the turn is given up',
    );
    await world.send(there, 'alice', 'asks-1');
    await sees(() => isParked(world), 'it began again and is parked');
    late.goOn();
    await here.waitForIdle();
    expect(await statuses(there)).toEqual({
      'asks-1': 'on record',
      'stop-1': 'waiting',
    });
    await approve(there, 'alice');
    await settle();
    expect(await statuses(there)).toEqual({
      'asks-1': 'answered',
      'stop-1': 'answered',
    });
    expect(world.calls).toEqual([
      'approved',
    ]);
    const heard = told(world.server.rounds.at(-1)?.input ?? []);
    expect(heard.filter((line) => line === 'user: asks-1')).toHaveLength(1);
  });

  it('tells whoever sent a message again that it was given up, when storage had not marked its turn', async () => {
    const world = new World(kind);
    const { storage } = world;
    assert(storage);
    await storage.set(RECORD, {
      items: [],
      turn: {
        executionId: 'failed',
        messageIds: [
          'asks-1',
        ],
        resourceId: 'alice',
        inputItems: [
          {
            type: 'message',
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: 'asks-1',
              },
            ],
          },
        ],
        stopped: {
          at: 1,
          reason: 'the model is down',
        },
      },
    });
    const late = lateHost(storage);
    const there = world.open();
    const { here, mend } = failing(world, late.storage, 'write');
    await here.execute('stop-1', {
      ...THREAD,
      ...INTERRUPT,
      resourceId: 'bob',
    });
    await Bun.sleep(5);
    mend();
    expect((await world.record()).turn?.sentAgain).toBeUndefined();
    await world.send(there, 'alice', 'asks-1');
    await sees(() => isParked(world), 'it began again and is parked');
    late.goOn();
    await here.waitForIdle();
    // Sent again before the thread had it as given up, it was a copy: it goes with its turn, and its
    // sender hears that.
    expect((await statuses(there))['asks-1']).toBe('dropped');
    await expect(there.getAgentResponse(THREAD)).rejects.toThrow('given up');
    await world.send(there, 'alice', 'asks-1');
    await sees(() => isParked(world), 'it is new now');
    await approve(there, 'alice');
    await settle();
    expect((await statuses(there))['asks-1']).toBe('answered');
    expect(world.calls).toEqual([
      'approved',
    ]);
  });

  it('stops the turn that it finds when storage could not say which one there was', async () => {
    const world = new World(kind);
    const { storage } = world;
    assert(storage);
    const late = lateHost(storage);
    const { here, mend } = failing(world, late.storage, 'read');
    await here.execute('stop-1', {
      ...THREAD,
      ...INTERRUPT,
      resourceId: 'bob',
    });
    await Bun.sleep(5);
    mend();
    const there = world.open();
    await world.send(there, 'alice', 'asks-1');
    await sees(() => isParked(world), 'her turn is parked');
    late.goOn();
    await here.waitForIdle();
    expect((await statuses(here))['asks-1']).toBe('dropped');
  });
});

describe.each([
  'plain',
  'swap',
  'guarded',
] as const)('an interrupt without an id (%s)', (kind) => {
  const interrupt = (harness: AgentHarness, resourceId = 'bob'): Promise<void> =>
    harness.execute('stop-1', {
      ...THREAD,
      ...INTERRUPT,
      resourceId,
    });

  /** Settles with `work`, or fails once that takes too long. */
  const inTime = <T>(work: Promise<T>): Promise<T> =>
    Promise.race([
      work,
      Bun.sleep(1e3).then(() => {
        throw new Error('it did not settle');
      }),
    ]);

  /** A host whose reads of the record wait from `hold` until `goOn`, or fail then. */
  const slowReads = (storage: StorageAdapter) => {
    const read = Promise.withResolvers<void>();
    read.promise.catch(() => undefined);
    let isSlow = false;
    return {
      storage: gated(storage, (key) => (isSlow && key === RECORD ? read.promise : undefined)),
      hold: () => {
        isSlow = true;
      },
      goOn: () => {
        isSlow = false;
        read.resolve();
      },
      fail: () => {
        isSlow = false;
        read.reject(new Error('disk'));
      },
    };
  };

  it.each([
    'has a turn that runs',
    'has none',
  ] as const)('is sent once storage has said which turn there is, to a host that %s', async (host) => {
    const world = new World(kind);
    const { storage } = world;
    assert(storage);
    const slow = slowReads(storage);
    const here = world.open(slow.storage);
    if (host === 'has a turn that runs') {
      world.held = 'first-1';
      await world.send(here, 'carol', 'first-1');
      await sees(() => world.ran.length === 1, 'her turn asks the model');
    }
    slow.hold();
    let isSent = false;
    const sent = interrupt(here).then(() => {
      isSent = true;
    });
    // The turn that runs here is stopped all the same, before storage has said anything.
    const status = world.held ? 'aborting' : 'idle';
    await sees(() => here.getStatus(THREAD).kind === status, `the thread is ${status}`);
    await Bun.sleep(20);
    expect(isSent).toBe(false);
    slow.goOn();
    await inTime(sent);
    world.release();
    await inTime(here.waitForIdle());
    expect(told(world.server.rounds.at(-1)?.input ?? []).at(-1)).toBe('user: stop-1');
  });

  it('goes on when storage cannot say which turn there is', async () => {
    const world = new World(kind);
    const { storage } = world;
    assert(storage);
    const slow = slowReads(storage);
    const here = world.open(slow.storage);
    world.held = 'first-1';
    await world.send(here, 'carol', 'first-1');
    await sees(() => world.ran.length === 1, 'her turn asks the model');
    slow.hold();
    const sent = interrupt(here);
    slow.fail();
    await inTime(sent);
    world.release();
    await inTime(here.waitForIdle());
    expect(told(world.server.rounds.at(-1)?.input ?? []).at(-1)).toBe('user: stop-1');
  });

  it('can be waited for by the turn that it stops', async () => {
    const world = new World(kind);
    let isSent = false;
    const here: AgentHarness = world.open(world.storage, (agent) =>
      runCode<ContextData, string, string>({
        id: 'asks-to-stop',
        execute: async (input, ctx) => {
          if (!isSent) {
            await inTime(interrupt(here));
            isSent = true;
          }
          return ctx.harness.run(agent, input, ctx);
        },
      }),
    );
    await world.send(here, 'carol', 'first-1');
    await inTime(here.waitForIdle());
    expect(isSent).toBe(true);
    expect(told(world.server.rounds.at(-1)?.input ?? []).at(-1)).toBe('user: stop-1');
  });

  it('is sent as the harness closes', async () => {
    const world = new World(kind);
    const here = world.open();
    world.held = 'first-1';
    await world.send(here, 'carol', 'first-1');
    await sees(() => world.ran.length === 1, 'her turn asks the model');
    const closed = here.close();
    // Whether a harness that closes still takes it is not the question here.
    await inTime(interrupt(here).catch(() => undefined));
    world.release();
    await inTime(closed);
  });

  if (kind !== 'plain') {
    it('is sent while another host has the thread, for no turn that this one begins later', async () => {
      const world = new World(kind);
      const { storage } = world;
      assert(storage);
      const late = lateHost(storage);
      const slow = slowReads(late.storage);
      const there = world.open();
      const here = world.open(slow.storage);
      await world.send(here, 'carol', 'first-1');
      await sees(() => here.getStatus(THREAD).kind === 'generating', 'her turn is to open');
      slow.hold();
      let isSent = false;
      const sent = interrupt(here).then(() => {
        isSent = true;
      });
      await Bun.sleep(20);
      expect(isSent).toBe(false);
      slow.goOn();
      await inTime(sent);
      await world.send(there, 'alice', 'asks-1');
      await sees(() => isParked(world), 'her turn is parked');
      late.goOn();
      await here.waitForIdle();
      expect((await statuses(there))['asks-1']).toBe('on record');
    });
  }
});
