/**
 * What whoever waits is told of an `abort()`: never that a message has no answer which another host's
 * turn still answers, and each time but once (spec 23a § New or a copy, § Whoever waits).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import { z } from 'zod';
import type { AgentHarness } from '../../src/harness/agent-harness';
import type { ParkConfig } from '../../src/harness/harness-options';
import type { SessionRecord } from '../../src/runtime/durable/session-store';
import { told } from '../_helpers';
import { approve, CountedThread, send, statusOf, until } from './_counted';
import { faulty, gated, leaseElsewhere, quickLooks, THREAD } from './_worker';

quickLooks();

const KINDS = [
  'swap',
  'guarded',
] as const;

const open: CountedThread[] = [];
const hosts: AgentHarness[] = [];
afterEach(async () => {
  for (const thread of open.splice(0)) {
    thread.stop();
  }
  await Promise.all(hosts.splice(0).map((host) => host.close()));
});

const SentSchema = z.looseObject({
  turn: z.looseObject({
    messageIds: z.array(z.string()),
  }),
  steers: z
    .array(
      z.looseObject({
        id: z.string(),
      }),
    )
    .optional(),
});

/** Lets `count` rounds of what is under way go by. */
async function ticks(count: number): Promise<void> {
  for (let at = 0; at < count; at += 1) {
    await Promise.resolve();
  }
}

function threadOf(kind: (typeof KINDS)[number]): CountedThread {
  const thread = new CountedThread(kind);
  open.push(thread);
  return thread;
}

function hostOf(thread: CountedThread): AgentHarness {
  const host = thread.open();
  hosts.push(host);
  return host;
}

/** Puts what `host` tells of its turns in `events`, as `<event> <message ids>`. */
async function collect(host: AgentHarness, events: string[]): Promise<void> {
  const ofTurn = new Map<unknown, string>();
  for await (const event of host.getFullStream(THREAD)) {
    if (event.source !== 'framework') {
      continue;
    }
    const { messageIds, turnId } = event.data;
    if (event.type.endsWith(':turn_started')) {
      ofTurn.set(turnId, String(messageIds));
    }
    if (event.type.endsWith(':turn_aborted')) {
      events.push(`aborted ${ofTurn.get(turnId)}`);
    }
    if (event.type.endsWith(':turn_replayed')) {
      events.push(`answered ${messageIds}`);
    }
  }
}

function follow(host: AgentHarness): string[] {
  const events: string[] = [];
  void collect(host, events);
  return events;
}

/** A turn of `m-1` runs on one host, which was sent the steer `again` too. */
async function running(kind: (typeof KINDS)[number], isHeard: boolean) {
  const thread = threadOf(kind);
  const first = hostOf(thread);
  const second = hostOf(thread);
  thread.hold('m-1');
  thread.hold('again');
  await send(first, 'm-1');
  expect(await until(() => thread.countOf('m-1') > 0, 5e3)).toBe(true);
  await send(first, 'again', {
    deliveryMode: 'next-item',
  });
  if (isHeard) {
    thread.letGo('m-1');
    expect(await until(() => thread.countOf('again') > 0, 5e3)).toBe(true);
  }
  return {
    thread,
    first,
    second,
  };
}

/** Another host answers the message `id` between two turns of the one that has it queued. */
async function noteAnswer({ storage }: CountedThread, id: string): Promise<void> {
  const record = await storage.get<SessionRecord>('session:t');
  assert(record);
  await storage.set('session:t', {
    ...record,
    steers: record.steers?.filter((steer) => steer.id !== id),
    done: [
      ...(record.done ?? []),
      {
        messageIds: [
          id,
        ],
        text: `re: ${id}`,
      },
    ],
  });
}

/** Its turn of `m-1` had the steer `again`, and failed as the model was to hear that. */
async function failed(kind: (typeof KINDS)[number]) {
  const all = await running(kind, false);
  const { thread, first } = all;
  thread.refuseNext();
  const response = told(first.getAgentResponse(THREAD));
  thread.letGo();
  expect(await response).not.toBe('resolved');
  await first.waitForIdle();
  return all;
}

describe.each(KINDS)('an abort of a start with a steer that another host has (%s)', (kind) => {
  for (const isHeard of [
    false,
    true,
  ]) {
    for (const deliveryMode of [
      'next-item',
      'next-turn',
    ] as const) {
      it(`leaves the steer to that host's turn, ${isHeard ? 'which heard it' : 'which is to hear it'} (${deliveryMode})`, async () => {
        const { thread, first, second } = await running(kind, isHeard);
        const events = follow(second);
        await send(second, 'again', {
          deliveryMode,
        });
        await send(second, 'm-2');
        const response = told(second.getAgentResponse(THREAD));
        await second.abort(THREAD);
        expect(await statusOf(second, 'again')).toBe('waiting');
        expect(first.getStatus(THREAD).kind).toBe('generating');
        thread.letGo();
        await first.waitForIdle();
        expect(await response).toBe('resolved');
        await second.waitForIdle();
        expect(await until(() => events.includes('answered again'), 5e3)).toBe(true);
        expect(
          events.filter((event) => event.startsWith('aborted') && event.includes('again')),
        ).toEqual([]);
        expect(await statusOf(second, 'again')).toBe('answered');
        expect(thread.countOf('again')).toBe(1);
      });
    }
  }

  it('leaves it a steer that came there as its turn began', async () => {
    // Each step of storage takes as many ticks, so that the steer comes at each point of the opening.
    const lost: string[] = [];
    let isBegun = false;
    for (let after = 0; !isBegun; after += 25) {
      const thread = threadOf(kind);
      const first = thread.open(gated(thread.storage, () => ticks(40)));
      hosts.push(first);
      const second = hostOf(thread);
      thread.hold('m-1');
      const started = send(first, 'm-1');
      await ticks(after);
      isBegun = thread.countOf('m-1') > 0 || after > 5e3;
      await send(first, 'again', {
        deliveryMode: 'next-item',
      });
      await started;
      expect(await until(() => thread.countOf('m-1') > 0, 5e3)).toBe(true);
      const { turn, steers = [] } = SentSchema.parse(await thread.storage.get('session:t'));
      if (steers.some(({ id }) => id === 'again') && !turn.messageIds.includes('again')) {
        await send(second, 'again');
        await second.abort(THREAD);
        if ((await statusOf(second, 'again')) !== 'waiting') {
          lost.push(`sent after ${after}`);
        }
      }
      thread.letGo();
    }
    expect(lost).toEqual([]);
  }, 3e4);

  it('gives up a steer that the other host has not begun with', async () => {
    const ran: string[] = [];
    let isBegun = false;
    for (let after = 0; !isBegun; after += 25) {
      const thread = threadOf(kind);
      const first = thread.open(gated(thread.storage, () => ticks(40)));
      hosts.push(first);
      const second = hostOf(thread);
      thread.hold('m-1');
      thread.hold('again');
      const started = send(first, 'm-1');
      // Until it has come there, what is dropped is not this one.
      await send(first, 'again', {
        deliveryMode: 'next-item',
      });
      await ticks(after);
      isBegun = thread.countOf('m-1') > 0 || after > 5e3;
      await send(second, 'again');
      await second.abort(THREAD);
      const isDropped = (await statusOf(second, 'again')) === 'dropped';
      await started;
      thread.letGo();
      await first.waitForIdle();
      await second.waitForIdle();
      if (isDropped && thread.countOf('again') > 0) {
        ran.push(`aborted after ${after}`);
      }
    }
    expect(ran).toEqual([]);
  }, 3e4);

  it('tells whoever waits the answer that was there before the abort was on record', async () => {
    const { thread, first } = await running(kind, true);
    const isAnswered = Promise.withResolvers<void>();
    let isAborting = false;
    const second = thread.open(
      gated(thread.storage, async (key, next) => {
        if (isAborting && key === 'session:t') {
          await isAnswered.promise;
        }
        return next;
      }),
    );
    hosts.push(second);
    const events = follow(second);
    await send(second, 'again');
    const response = told(second.getAgentResponse(THREAD));
    isAborting = true;
    const aborted = second.abort(THREAD);
    thread.letGo();
    await first.waitForIdle();
    isAnswered.resolve();
    await aborted;
    expect(await response).toBe('resolved');
    expect(await until(() => events.length > 0, 5e3)).toBe(true);
    expect(events).toEqual([
      'answered again',
    ]);
    expect(await statusOf(second, 'again')).toBe('answered');
  });

  it.each([
    'alone',
    'with another message',
  ])('tells an answer once when the abort comes as the start tells it, %s', async (how) => {
    const isAlone = how === 'alone';
    for (let at = 1; at <= (isAlone ? 6 : 8); at += 1) {
      const { thread, first } = await running(kind, true);
      const isAnswered = Promise.withResolvers<void>();
      let isWaiting = false;
      let left = at;
      let aborted: Promise<unknown> | undefined;
      const second: AgentHarness = thread.open(
        gated(thread.storage, async () => {
          if (!isWaiting) {
            return;
          }
          await isAnswered.promise;
          left -= 1;
          if (left === 0) {
            aborted = second.abort(THREAD);
          }
        }),
      );
      hosts.push(second);
      const events = follow(second);
      if (!isAlone) {
        // They wait behind another start, and so are in one once that was aborted.
        await send(second, 'm-0');
      }
      await send(second, 'again');
      if (!isAlone) {
        await send(second, 'm-2');
        await second.abort(THREAD);
      }
      expect(await until(() => second.getStatus(THREAD).kind === 'generating', 5e3)).toBe(true);
      const response = told(second.getAgentResponse(THREAD));
      isWaiting = true;
      thread.letGo();
      await first.waitForIdle();
      isAnswered.resolve();
      expect(await until(() => aborted !== undefined, 5e3)).toBe(true);
      await aborted;
      await second.waitForIdle();
      expect(await response).toBe('resolved');
      // The next look at the record tells nothing either.
      expect(await told(second.getAgentResponse(THREAD))).toBe('resolved');
      expect(events.filter((event) => event.includes('again'))).toEqual([
        'answered again',
      ]);
    }
  }, 3e4);

  it('leaves the steer to that turn, too, when the start fails for another reason just then', async () => {
    const { thread, first } = await running(kind, true);
    let isFailing = false;
    let aborted: Promise<string> | undefined;
    const second: AgentHarness = thread.open(
      gated(thread.storage, async (key) => {
        if (!isFailing || key === 'session:t') {
          return;
        }
        // The start looks at the lease, which fails once the abort is on its way.
        isFailing = false;
        aborted = second.abort(THREAD).then(() => 'done', String);
        await Bun.sleep(5);
        throw new Error('disk');
      }),
      {
        park: {
          taskPollMs: 20,
        },
      },
    );
    hosts.push(second);
    const events = follow(second);
    await send(second, 'again');
    const response = told(second.getAgentResponse(THREAD));
    isFailing = true;
    expect(await until(() => aborted !== undefined, 5e3)).toBe(true);
    expect(await aborted).toBe('done');
    expect(await statusOf(second, 'again')).toBe('waiting');
    thread.letGo();
    await first.waitForIdle();
    expect(await response).toBe('resolved');
    expect(await until(() => events.length > 0, 2e3)).toBe(true);
    expect(events).toEqual([
      'answered again',
    ]);
    expect(await told(second.getAgentResponse(THREAD))).toBe('resolved');
  });

  it.each([
    [
      'answered',
      'given up',
    ],
    [
      'failed',
      'given up',
    ],
    [
      'answered',
      'answered',
    ],
    [
      'failed',
      'answered',
    ],
  ])(
    'gives nothing of an earlier turn that %s, once a start told that its message was %s',
    async (how, became) => {
      let hits = 0;
      for (let at = 1; at <= 60; at += 1) {
        const thread = threadOf(kind);
        const first = hostOf(thread);
        let left = at;
        let hasEnded = false;
        let hasBegun = false;
        let aborted: Promise<unknown> | undefined;
        const second: AgentHarness = thread.open(
          gated(thread.storage, async (_key, next) => {
            // From where the turn before is over.
            const record = JSON.stringify(next) ?? '';
            hasEnded ||= /"done":\[\{|"stopped":/.test(record);
            hasBegun ||= /"messageIds":\["m-2"\]/.test(record);
            left -= hasEnded ? 1 : 0;
            if (left === 0) {
              aborted = second.abort(THREAD);
            }
          }),
        );
        hosts.push(second);
        thread.hold('m-0');
        await send(second, 'm-0');
        expect(await until(() => thread.countOf('m-0') > 0, 5e3)).toBe(true);
        for (const id of [
          'again',
          'm-2',
        ]) {
          await send(second, id, {
            deliveryMode: 'next-turn',
          });
        }
        if (became === 'given up') {
          await send(first, 'again');
          await first.abort(THREAD);
          expect(await statusOf(first, 'again')).toBe('dropped');
        } else {
          await noteAnswer(thread, 'again');
        }
        const events = follow(second);
        if (how === 'failed') {
          thread.refuseNext();
        }
        thread.letGo();
        await second.waitForIdle();
        await aborted;
        // The abort is to come in the start that told of the one, and before the other had a turn.
        if (hasBegun || (await statusOf(second, 'm-2')) !== 'dropped') {
          continue;
        }
        hits += 1;
        expect(events.join()).toContain('again');
        const given = await second.getAgentResponse(THREAD).then(({ text }) => text, String);
        expect(given).toMatch(became === 'given up' ? /cancelled|given up/i : /^re: again$/);
      }
      // The others came as the earlier turn ended, or once the next had its answer.
      expect(hits).toBeGreaterThan(5);
    },
    3e4,
  );

  it.each([
    false,
    true,
  ])('tells who sent a steer that it was given up, though its turn goes on and answers (heard: %p)', async (isHeard) => {
    const { thread, first, second } = await running(kind, isHeard);
    const events = follow(first);
    await second.abort(THREAD);
    // It is sent again before its host has learned of the abort.
    await send(first, 'm-1');
    thread.letGo();
    await first.waitForIdle();
    await told(first.getAgentResponse(THREAD));
    const ofIt = (): string[] => events.filter((event) => event.includes('again'));
    expect(await until(() => ofIt().length > 0, 2e3)).toBe(true);
    expect(await statusOf(first, 'again')).toBe('dropped');
    expect(ofIt()).toHaveLength(1);
    expect(ofIt()[0]).toStartWith('aborted');
  });

  it('gives up a steer that a turn had which failed', async () => {
    const { thread, first, second } = await failed(kind);
    await leaseElsewhere(thread.storage);
    await send(second, 'again');
    const response = told(second.getAgentResponse(THREAD));
    await second.abort(THREAD);
    expect(await response).toContain('Cancelled');
    expect(await statusOf(second, 'again')).toBe('dropped');
    // The turn runs again without it, and answers its own message alone.
    await leaseElsewhere(thread.storage, 0);
    await send(first, 'm-1');
    await first.waitForIdle();
    expect(await statusOf(second, 'm-1')).toBe('answered');
    expect(await statusOf(second, 'again')).toBe('dropped');
    expect(thread.countOf('again')).toBe(0);
    // So it is new when it is sent once more.
    await send(second, 'again');
    await second.waitForIdle();
    expect(await statusOf(second, 'again')).toBe('answered');
    expect(thread.countOf('again')).toBe(1);
  });

  it('has a steer that is sent once more as its failed turn runs again be heard', async () => {
    const { thread, first, second } = await failed(kind);
    await leaseElsewhere(thread.storage);
    await send(second, 'again');
    await second.abort(THREAD);
    await leaseElsewhere(thread.storage, 0);
    thread.hold('m-2');
    await send(first, 'm-2', {
      deliveryMode: 'next-item',
    });
    await send(first, 'm-1');
    await send(second, 'again');
    thread.letGo();
    await first.waitForIdle();
    await second.waitForIdle();
    expect(await statusOf(second, 'again')).toBe('answered');
    expect(thread.countOf('again')).toBe(1);
  });

  it.each([
    false,
    true,
  ])("tells whoever waits when the other host's turn fails after that (heard: %p)", async (isHeard) => {
    const { thread, first } = await running(kind, isHeard);
    const second = thread.open(thread.storage, {
      park: {
        taskPollMs: 20,
      },
    });
    hosts.push(second);
    const events = follow(second);
    await send(second, 'again');
    const response = told(second.getAgentResponse(THREAD));
    await second.abort(THREAD);
    expect(await statusOf(second, 'again')).toBe('waiting');
    thread.refuseNext();
    thread.letGo();
    await first.waitForIdle();
    expect(await response).toContain('its turn failed');
    await expect(second.getAgentResponse(THREAD)).rejects.toThrow('its turn failed');
    expect(events).toHaveLength(1);
    // It can be sent again, and runs then.
    await send(second, 'again');
    await second.waitForIdle();
    expect(await statusOf(second, 'again')).toBe('answered');
  });

  it.each([
    false,
    true,
  ])('gives up a steer with the turn that it stops (its host died: %p)', async (isDead) => {
    const thread = threadOf(kind);
    const dying = faulty(thread.storage, 'fails');
    const first = thread.open(dying.storage);
    const second = hostOf(thread);
    thread.hold('m-1');
    await send(first, 'm-1');
    expect(await until(() => thread.countOf('m-1') > 0, 5e3)).toBe(true);
    await send(first, 'again', {
      deliveryMode: 'next-item',
    });
    // Both wait behind another start, and so are in one once that was aborted.
    await send(second, 'm-0');
    await send(second, 'm-1');
    await send(second, 'again');
    await second.abort(THREAD);
    expect(await until(() => second.getStatus(THREAD).kind === 'generating', 5e3)).toBe(true);
    if (isDead) {
      dying.die();
    } else {
      hosts.push(first);
    }
    const response = told(second.getAgentResponse(THREAD));
    await second.abort(THREAD);
    expect(await response).toContain('Cancelled');
    expect(await statusOf(second, 'again')).toBe('dropped');
    if (isDead) {
      await thread.expire();
    }
    thread.letGo();
    if (!isDead) {
      await first.waitForIdle();
    }
    await second.wake(THREAD);
    await second.waitForIdle();
    expect(await statusOf(second, 'again')).toBe('dropped');
    expect(thread.countOf('again')).toBe(0);
  });

  it.each([
    'next-item',
    'between-rounds',
  ] as const)('gives up a steer that only the host of the abort was sent (%s)', async (deliveryMode) => {
    const { thread, first, second } = await running(kind, false);
    const events = follow(second);
    await send(second, 'm-2');
    // The thread keeps it, though the turn that runs elsewhere never gets it.
    await send(second, 'm-3', {
      deliveryMode,
    });
    await second.abort(THREAD);
    await until(() => second.getStatus(THREAD).kind === 'generating', 50);
    await second.abort(THREAD);
    expect(await statusOf(second, 'm-3')).toBe('dropped');
    expect(events).toEqual([
      'aborted m-2',
      'aborted m-3',
    ]);
    thread.letGo();
    await first.waitForIdle();
    await second.waitForIdle();
    expect(await statusOf(second, 'm-1')).toBe('answered');
    expect(thread.countOf('m-3')).toBe(0);
  });

  it('tells whoever waits the answer when that is there by the time the start has ended', async () => {
    const { thread, first } = await running(kind, true);
    const isAnswered = Promise.withResolvers<void>();
    let isAborting = false;
    let hasMark = false;
    // The abort is on record, and the other host answers before this one looks at the record again.
    const second = thread.open(
      gated(thread.storage, async (key, next) => {
        if (isAborting && key === 'session:t' && next === undefined && hasMark) {
          await isAnswered.promise;
        }
        hasMark ||= isAborting && key === 'session:t' && next !== undefined;
      }),
    );
    hosts.push(second);
    // Both wait behind another start, and so are in one once that was aborted.
    await send(second, 'm-0');
    await send(second, 'again');
    await send(second, 'm-2');
    await second.abort(THREAD);
    expect(await until(() => second.getStatus(THREAD).kind === 'generating', 5e3)).toBe(true);
    const response = told(second.getAgentResponse(THREAD));
    isAborting = true;
    const aborted = second.abort(THREAD);
    expect(await until(() => hasMark, 5e3)).toBe(true);
    thread.letGo();
    await first.waitForIdle();
    isAnswered.resolve();
    await aborted;
    expect(await response).toBe('resolved');
  });

  it('gives up a message that no turn has', async () => {
    const { thread, first, second } = await running(kind, false);
    const events = follow(second);
    await send(second, 'm-2');
    await second.abort(THREAD);
    expect(events).toEqual([
      'aborted m-2',
    ]);
    thread.letGo();
    await first.waitForIdle();
    expect(await statusOf(second, 'm-2')).toBe('dropped');
    expect(thread.countOf('m-2')).toBe(0);
  });
});

describe.each(KINDS)('what is told of a message whose turn failed (%s)', (kind) => {
  it('is the answer of its next run, which has the model hear it', async () => {
    const thread = threadOf(kind);
    const first = hostOf(thread);
    const second = hostOf(thread);
    // The turn of `again` fails, and its message is sent again behind one that takes its place.
    thread.refuseNext();
    await send(first, 'again');
    await first.waitForIdle();
    await Promise.all([
      send(first, 'm-1', {
        deliveryMode: 'next-item',
      }),
      send(first, 'again', {
        deliveryMode: 'next-item',
      }),
      thread.refuseNext(),
    ]);
    await first.waitForIdle();
    expect(thread.countOf('again')).toBe(0);
    await send(second, 'm-1');
    await second.waitForIdle();
    expect(await statusOf(second, 'm-1')).toBe('answered');
    expect(await statusOf(second, 'again')).toBe('answered');
    expect(thread.countOf('again')).toBe(1);
    // Sent again, it is a copy.
    await send(second, 'again');
    await second.waitForIdle();
    expect(await statusOf(second, 'again')).toBe('answered');
    expect(thread.countOf('again')).toBe(1);
  });

  it('keeps nobody waiting where that turn ran, once another message is answered', async () => {
    const { thread, first } = await running(kind, false);
    await thread.storage.set('session:t', {
      ...SentSchema.parse(await thread.storage.get('session:t')),
      done: [
        {
          messageIds: [
            'm-0',
          ],
          text: 'done before',
        },
      ],
    });
    // It comes again, and is answered once the turn that has the steer has failed.
    await send(first, 'm-0', {
      deliveryMode: 'next-turn',
    });
    thread.refuseNext();
    thread.letGo();
    await first.waitForIdle();
    expect(await statusOf(first, 'm-0')).toBe('answered');
    expect(await told(first.getAgentResponse(THREAD))).toContain("Step 'agent' failed");
  });

  /** A turn of `m-1` that had taken `steer` failed on the first of two hosts, and nowhere else yet. */
  async function failedOnFirst(steer: string, park: ParkConfig = {}, before?: () => void) {
    const thread = threadOf(kind);
    const first = thread.open(thread.storage, {
      before,
      steerWhileHeld: 'defer',
      park: {
        taskPollMs: 20,
        ...park,
      },
    });
    const second = thread.open(thread.storage, {
      before,
      steerWhileHeld: 'defer',
    });
    hosts.push(first, second);
    thread.hold('m-1');
    await send(first, 'm-1');
    expect(await until(() => thread.countOf('m-1') > 0, 5e3)).toBe(true);
    await send(first, steer, {
      deliveryMode: 'next-item',
    });
    thread.refuseNext();
    thread.letGo();
    await first.waitForIdle();
    return {
      thread,
      first,
      second,
    };
  }

  it('is told to who waits where that turn failed first, when it fails again elsewhere', async () => {
    const { thread, first, second } = await failedOnFirst('again');
    thread.hold('again');
    await send(second, 'm-1');
    expect(await until(() => thread.countOf('again') > 0, 5e3)).toBe(true);
    await send(first, 'again');
    const response = told(first.getAgentResponse(THREAD));
    await first.abort(THREAD);
    expect(await statusOf(first, 'again')).toBe('waiting');
    thread.refuseNext();
    thread.letGo();
    await second.waitForIdle();
    expect(await response).toContain('its turn failed');
    expect(await told(first.getAgentResponse(THREAD))).toContain('its turn failed');
  });

  it.each([
    'hold two',
    'm-3',
  ])('is told where that turn failed first, when %s was sent there since', async (since) => {
    // The first host is not to go on with the turn itself.
    const { thread, first, second } = await failedOnFirst('hold two', {
      autoWake: false,
    });
    await send(second, 'm-1');
    expect(await until(async () => (await second.pending(THREAD)).length > 0, 5e3)).toBe(true);
    await second.waitForIdle();
    const events = follow(first);
    await send(first, since, {
      deliveryMode: 'between-rounds',
    });
    await first.waitForIdle();
    // The turn goes on with it there, and fails once more.
    thread.refuseNext();
    await approve(second);
    await second.waitForIdle();
    await told(first.getAgentResponse(THREAD));
    const ofIt = (): string[] => events.filter((event) => event.includes(since));
    expect(await until(() => ofIt().length > 0, 2e3)).toBe(true);
    expect(ofIt()).toHaveLength(1);
    expect(ofIt()[0]).toStartWith('aborted');
  });

  it('is told its answer alone where that turn failed twice, the second time before it had it', async () => {
    let isFailing = false;
    const { thread, first, second } = await failedOnFirst('again', {}, () => {
      if (isFailing) {
        throw new Error('no luck');
      }
    });
    const events = follow(first);
    const ofIt = (): string[] => events.filter((event) => event.includes('again'));
    isFailing = true;
    await send(first, 'm-1');
    await first.waitForIdle();
    // The harness looks at the record several times, and says nothing.
    await Bun.sleep(100);
    expect(await statusOf(first, 'again')).toBe('waiting');
    expect(ofIt()).toEqual([]);
    expect(await told(first.getAgentResponse(THREAD))).toContain('no luck');
    isFailing = false;
    await send(second, 'm-1');
    await second.waitForIdle();
    expect(await until(() => ofIt().length > 0, 2e3)).toBe(true);
    expect(ofIt()).toEqual([
      'answered again',
    ]);
    expect(thread.countOf('again')).toBe(1);
  });

  it('is told where that turn failed first, when it parked there next and then failed elsewhere', async () => {
    const { thread, first, second } = await failedOnFirst('hold two', {
      autoWake: false,
    });
    const events = follow(first);
    await send(first, 'm-1');
    await first.waitForIdle();
    expect((await first.pending(THREAD)).length).toBe(1);
    expect(events.filter((event) => event.includes('hold two'))).toEqual([]);
    thread.refuseNext();
    await approve(second);
    await second.waitForIdle();
    expect(await told(first.getAgentResponse(THREAD))).toContain('its turn failed');
    expect(await until(() => events.includes('aborted m-1,hold two'), 2e3)).toBe(true);
    expect(events.filter((event) => event.includes('hold two'))).toHaveLength(1);
  });

  it('is told where that turn failed first, when it is answered after it failed elsewhere', async () => {
    const { thread, first, second } = await failedOnFirst('again');
    const events = follow(first);
    const ofIt = (): string[] => events.filter((event) => event.includes('again'));
    thread.refuseNext();
    await send(second, 'm-1');
    await second.waitForIdle();
    expect(await until(() => ofIt().length > 0, 2e3)).toBe(true);
    // The harness looks at the record several times, and says it once.
    await Bun.sleep(100);
    expect(ofIt()).toHaveLength(1);
    expect(ofIt()[0]).toStartWith('aborted');
    await send(second, 'm-1');
    await second.waitForIdle();
    expect(await until(() => ofIt().length > 1, 2e3)).toBe(true);
    expect(ofIt().slice(1)).toEqual([
      'answered again',
    ]);
  });

  it('is told once where that turn parked, as it fails elsewhere, then there and elsewhere again', async () => {
    let isFailing = false;
    const thread = threadOf(kind);
    const [first, second] = [
      false,
      true,
    ].map((autoWake) =>
      thread.open(thread.storage, {
        before: () => {
          if (isFailing) {
            isFailing = false;
            throw new Error('no luck');
          }
        },
        steerWhileHeld: 'defer',
        park: {
          taskPollMs: 20,
          autoWake,
        },
      }),
    );
    assert(first && second);
    hosts.push(first, second);
    thread.hold('m-1');
    await send(first, 'm-1');
    expect(await until(() => thread.countOf('m-1') > 0, 5e3)).toBe(true);
    await send(first, 'hold two', {
      deliveryMode: 'next-item',
    });
    thread.letGo();
    await first.waitForIdle();
    const events = follow(second);
    const ofIt = (): string[] => events.filter((event) => event.includes('hold two'));
    await second.wake(THREAD);
    await second.waitForIdle();
    isFailing = true;
    await send(first, 'm-1');
    await first.waitForIdle();
    expect(await until(() => ofIt().length > 0, 2e3)).toBe(true);
    // The first waits as that turn runs on the second, and goes on with it as soon as it has failed there.
    thread.refuseNext();
    await approve(second);
    isFailing = true;
    await send(first, 'm-1');
    await second.waitForIdle();
    await first.waitForIdle();
    // The harness looks at the record several times.
    await Bun.sleep(100);
    expect(ofIt()).toHaveLength(1);
  });

  it('is not that of a turn which has it no more, as it was given up and sent again', async () => {
    const thread = threadOf(kind);
    await thread.storage.set('session:t', {
      turn: {
        executionId: 'given-up',
        messageIds: [
          'm-1',
        ],
        takenSteers: [
          'again',
        ],
        // Sent again to a host that died since.
        sentAgain: [
          'again',
        ],
        stopped: {
          at: Date.now(),
          reason: 'aborted',
        },
      },
      unanswered: [
        {
          id: 'm-1',
          status: 'dropped',
        },
      ],
      items: [],
      steers: [],
    });
    const host = hostOf(thread);
    await send(host, 'm-1');
    await host.waitForIdle();
    expect(await statusOf(host, 'm-1')).toBe('answered');
    expect(await statusOf(host, 'again')).toBe('retry');
    expect(thread.countOf('again')).toBe(0);
    await send(host, 'again');
    await host.waitForIdle();
    expect(await statusOf(host, 'again')).toBe('answered');
    expect(thread.countOf('again')).toBe(1);
  });

  it('is told to who waited for a turn that is gone, when an abort drops it as its own begins', async () => {
    const thread = threadOf(kind);
    const dying = faulty(thread.storage, 'fails');
    const first = thread.open(dying.storage);
    const third = hostOf(thread);
    let isBeginning = false;
    let aborted: ReturnType<AgentHarness['abort']> | undefined;
    const second = thread.open(
      gated(thread.storage, async (key, next) => {
        if (!isBeginning || key !== 'session:t' || next === undefined) {
          return;
        }
        isBeginning = false;
        aborted = third.abort(THREAD);
        await aborted;
      }),
    );
    hosts.push(second);
    thread.hold('m-1');
    await send(first, 'm-1');
    expect(await until(() => thread.countOf('m-1') > 0, 5e3)).toBe(true);
    for (const id of [
      'm-2',
      'again',
    ]) {
      await send(second, id, {
        deliveryMode: 'between-rounds',
      });
    }
    // The host of that turn dies. The abort leaves the steer to it, and so whoever waits.
    dying.die();
    await thread.expire();
    await send(second, 'again', {
      deliveryMode: 'next-item',
    });
    await second.abort(THREAD);
    await second.waitForIdle();
    // The turn that replaces it takes the steer, and fails.
    thread.refuseNext();
    await send(third, 'm-3');
    await third.waitForIdle();
    isBeginning = true;
    await send(second, 'again', {
      deliveryMode: 'next-item',
    });
    await second.waitForIdle();
    expect(aborted).toBeDefined();
    await aborted;
    expect(await statusOf(second, 'again')).toBe('dropped');
    expect(await told(second.getAgentResponse(THREAD))).toContain('given up before it could begin');
  });
});

describe.each(KINDS)('a wake that names a turn which was aborted (%s)', (kind) => {
  it.each([
    'the host that ran it',
    'another host',
  ])('wakes nothing on %s, and tells nobody again', async (where) => {
    const thread = threadOf(kind);
    const first = hostOf(thread);
    const here = where === 'another host' ? hostOf(thread) : first;
    thread.hold('m-1');
    await send(first, 'm-1');
    expect(await until(() => thread.countOf('m-1') > 0, 5e3)).toBe(true);
    const { turn } = (await first.getStoredThread(THREAD.threadId)) ?? {};
    const events = follow(here);
    const aborted = first.abort(THREAD);
    thread.letGo();
    await aborted;
    await first.waitForIdle();
    for (let time = 0; time < 3; time += 1) {
      const woken = await here.wake({
        ...THREAD,
        executionId: turn?.executionId,
      });
      await here.waitForIdle();
      expect(woken).toEqual([]);
    }
    expect(events).toEqual(
      where === 'another host'
        ? []
        : [
            'aborted m-1',
          ],
    );
    // Sent again, its message is new.
    await send(here, 'm-1');
    await here.waitForIdle();
    expect(await statusOf(here, 'm-1')).toBe('answered');
  });
});
