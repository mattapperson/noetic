/**
 * What is told of a turn as storage fails, or another host is first to go on with it: what its
 * record says (spec 23a § New or a copy). While the record has the turn live, nobody is told that
 * it failed. The flow has no model, so these hosts open no port.
 */

import { describe, expect, it } from 'bun:test';
import type { ContextData, HeldCall, StorageAdapter } from '@noetic-tools/types';
import { z } from 'zod';
import { invokeTool } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import type { Storage } from './_worker';
import { faulty, gated, storageOf, THREAD } from './_worker';

//#region Helpers

const KINDS = [
  'swap',
  'guarded',
] as const;
const FAULTS = [
  'fails',
  'lands and fails',
] as const;
const CELLS = KINDS.flatMap((kind) =>
  FAULTS.map((fault) => ({
    kind,
    fault,
  })),
);
const MAX_OPS = 150;
const RECORD = `session:${THREAD.threadId}`;

const RowSchema = z.looseObject({
  turn: z
    .looseObject({
      stopped: z.unknown().optional(),
      stuck: z.unknown().optional(),
    })
    .optional(),
  done: z.array(z.unknown()).optional(),
});

/** A host whose flow is one tool call that a person has to approve. */
class Host {
  readonly harness: AgentHarness;
  /** The turn events that a follower here hears. */
  readonly heard: string[] = [];
  /** The tool throws on this host. */
  isBroken = false;
  /** How often the tool ran, over all hosts that share it. */
  readonly #runs: string[];

  constructor(storage: StorageAdapter, runs: string[], autoWake = false) {
    this.#runs = runs;
    this.harness = new AgentHarness({
      name: 'approves',
      params: {},
      agentGraph: invokeTool<ContextData, string, string>({
        id: 'pay',
        tool: tool({
          name: 'pay',
          description: 'Pays',
          input: z.string(),
          output: z.string(),
          needsApproval: true,
          execute: async () => {
            this.#runs.push('paid');
            if (this.isBroken) {
              throw new Error('no money');
            }
            return 'paid';
          },
        }),
        args: () => '',
      }),
      environment: {
        storage: {
          adapter: storage,
          park: {
            graceMs: 0,
            autoWake,
            ...(autoWake && {
              taskPollMs: 5,
            }),
          },
          lease: {
            cut: {
              delayMs: 0,
            },
          },
        },
      },
    });
    void this.#follow().catch(() => undefined);
  }

  async #follow(): Promise<void> {
    for await (const { type } of this.harness.getFullStream(THREAD)) {
      const [, name = ''] = type.split(':');
      if (/^turn_(parked|cut|aborted|completed|replayed)$/.test(name)) {
        this.heard.push(name.slice('turn_'.length));
      }
    }
  }

  send(messageId = 'm-1'): Promise<void> {
    return this.harness.execute('go', {
      ...THREAD,
      messageId,
      deliveryMode: 'next-turn',
    });
  }

  allow({ callId }: Pick<HeldCall, 'callId'>): Promise<void> {
    return this.harness.execute(
      {
        type: 'noetic:decision',
        callId,
        action: 'allow',
      },
      THREAD,
    );
  }

  /** What whoever waits for the thread's turn here is told, or that it is nothing for `ms`. */
  told(ms = 1e3): Promise<string> {
    return Promise.race([
      this.harness.getAgentResponse(THREAD).then(
        ({ parked, cut, text }) => (parked ? 'parked' : cut ? 'cut' : text),
        (error: unknown) => `error ${String(error)}`,
      ),
      Bun.sleep(ms).then(() => 'nothing'),
    ]);
  }
}

const quietly = (work: Promise<unknown>): Promise<unknown> => work.catch(() => undefined);
const rowOf = async (storage: StorageAdapter) => RowSchema.parse((await storage.get(RECORD)) ?? {});

/** Storage on which a host that is gone by now parked the turn, and the call that it holds. */
async function parked(kind: Exclude<Storage, 'none'>) {
  const storage = storageOf(kind);
  const runs: string[] = [];
  const first = new Host(storage, runs);
  await first.send();
  await first.told();
  const [call] = await first.harness.pending(THREAD);
  await first.harness.close();
  return {
    storage,
    runs,
    callId: call?.callId ?? '',
  };
}

/** `attempt` for each operation in turn, until it resolves undefined: none is left. */
async function sweep(attempt: (at: number) => Promise<string | undefined>): Promise<{
  wrong: string[];
  operations: number;
}> {
  const wrong: string[] = [];
  let at = 1;
  for (; at < MAX_OPS; at += 1) {
    const problem = await attempt(at);
    if (problem === undefined) {
      break;
    }
    if (problem !== '') {
      wrong.push(`operation ${at}: ${problem}`);
    }
  }
  return {
    wrong,
    operations: at - 1,
  };
}

/** Wakes the thread, and approves what it asks for, until its turn is over. */
async function finish(host: Host): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await quietly(host.harness.wake(THREAD));
    await host.harness.waitForIdle();
    for (const call of await host.harness.pending(THREAD)) {
      await host.allow(call);
    }
  }
  await host.harness.waitForIdle();
}

/** Whether somebody was told that the turn failed, though the record has it live. */
async function isToldTooSoon(storage: StorageAdapter, told: string): Promise<boolean> {
  const { turn } = await rowOf(storage);
  return told.startsWith('error') && turn !== undefined && !turn.stopped && !turn.stuck;
}

//#endregion

/** What is wrong once the turn is over: it has one answer, and whoever waits on `host` hears it. */
async function problemAtEnd(storage: StorageAdapter, host: Host, runs: string[]): Promise<string> {
  const { turn, done = [] } = await rowOf(storage);
  const told = await host.told();
  // A tool runs again only when storage did not take its result.
  return !turn && done.length === 1 && told === 'paid' && runs.length > 0
    ? ''
    : `ended with '${told}', ${done.length} answers, ${runs.length} runs`;
}

describe('storage that fails once', () => {
  it.each(CELLS)('as a decision brings a turn back: %j', async ({ kind, fault }) => {
    const { wrong, operations } = await sweep(async (at) => {
      const { storage, runs, callId } = await parked(kind);
      const broken = faulty(storage, fault);
      const host = new Host(broken.storage, runs);
      const allow = (): Promise<void> =>
        host.allow({
          callId,
        });
      broken.arm(at);
      const isRefused = await allow().then(
        () => false,
        () => true,
      );
      const told = await host.told(20);
      await host.harness.waitForIdle();
      broken.disarm();
      const isTooSoon = await isToldTooSoon(storage, told);
      if (isRefused) {
        await quietly(allow());
      }
      await finish(host);
      const atEnd = await problemAtEnd(storage, host, runs);
      await host.harness.close();
      if (!broken.isHit()) {
        return undefined;
      }
      return isTooSoon ? `told ${told}` : atEnd;
    });
    expect(wrong).toEqual([]);
    expect(operations).toBeGreaterThan(30);
    expect(operations).toBeLessThan(MAX_OPS - 1);
  }, 6e4);

  it.each(CELLS)('as a turn parks: %j', async ({ kind, fault }) => {
    const { wrong, operations } = await sweep(async (at) => {
      const storage = storageOf(kind);
      const runs: string[] = [];
      const broken = faulty(storage, fault);
      const host = new Host(broken.storage, runs);
      broken.arm(at);
      const isRefused = await host.send().then(
        () => false,
        () => true,
      );
      const told = await host.told(20);
      await host.harness.waitForIdle();
      broken.disarm();
      const isTooSoon = await isToldTooSoon(storage, told);
      if (isRefused || told.startsWith('error')) {
        await host.send();
      }
      await finish(host);
      const atEnd = await problemAtEnd(storage, host, runs);
      await host.harness.close();
      if (!broken.isHit()) {
        return undefined;
      }
      return isTooSoon ? `told ${told}` : atEnd;
    });
    expect(wrong).toEqual([]);
    expect(operations).toBeGreaterThan(30);
    expect(operations).toBeLessThan(MAX_OPS - 1);
  }, 6e4);

  it.each(
    CELLS.flatMap((cell) =>
      [
        true,
        false,
      ].map((autoWake) => ({
        ...cell,
        autoWake,
      })),
    ),
  )('as a turn that parked elsewhere is aborted: %j', async ({ kind, fault, autoWake }) => {
    const { wrong, operations } = await sweep(async (at) => {
      const { storage, runs } = await parked(kind);
      const broken = faulty(storage, fault);
      const host = new Host(broken.storage, runs, autoWake);
      broken.arm(at);
      const isAborted = await host.harness.abort(THREAD).then(
        () => true,
        () => false,
      );
      await Bun.sleep(1);
      const heard = host.heard.join();
      broken.disarm();
      await host.harness.close();
      if (!broken.isHit()) {
        return undefined;
      }
      // An abort that failed is told to who asked for it.
      return !isAborted || heard === 'aborted' ? '' : `followers heard '${heard}'`;
    });
    expect(wrong).toEqual([]);
    expect(operations).toBeGreaterThan(5);
    expect(operations).toBeLessThan(MAX_OPS - 1);
  }, 6e4);
});

describe.each(KINDS)('two hosts that take one approval, on %s', (kind) => {
  it('both tell of the answer, and the tool runs once', async () => {
    let bothTook = 0;
    for (let round = 0; round < 20; round += 1) {
      const { storage, runs, callId } = await parked(kind);
      const slow = (): StorageAdapter => gated(storage, () => Bun.sleep(round % 3));
      const hosts = [
        new Host(slow(), runs),
        new Host(slow(), runs),
      ];
      const took = await Promise.allSettled(
        hosts.map((host) =>
          host.allow({
            callId,
          }),
        ),
      );
      // One that comes once the turn is over is refused.
      if (took.every(({ status }) => status === 'fulfilled')) {
        bothTook += 1;
        expect(await Promise.all(hosts.map((host) => host.told(3e3)))).toEqual([
          'paid',
          'paid',
        ]);
        expect(hosts.map(({ heard }) => heard.join()).sort()).toEqual([
          'completed',
          'replayed',
        ]);
      }
      expect(runs).toHaveLength(1);
      await Promise.all(hosts.map(({ harness }) => harness.close()));
    }
    expect(bothTook).toBeGreaterThan(5);
  }, 6e4);

  it('one tells that the turn got stuck on the other', async () => {
    const { storage, runs, callId } = await parked(kind);
    let isStuck = false;
    const host = new Host(
      gated(storage, async (key, next) => {
        // The other host has it for a moment, just before this one gets the lease.
        if (key.startsWith('turn-lease:') && next !== undefined && !isStuck) {
          isStuck = true;
          const row = await rowOf(storage);
          await storage.set(RECORD, {
            ...row,
            turn: {
              ...row.turn,
              parked: undefined,
              stuck: {
                path: '/pay#0',
                from: 'v1',
                to: 'v2',
              },
            },
          });
        }
      }),
      runs,
    );
    await host.allow({
      callId,
    });
    const told = await host.told();
    expect(told).toContain('stuck');
    // What its own host is told, and not that the turn was given up.
    expect(told).not.toContain('Cancelled');
    expect(isStuck).toBe(true);
    expect(runs).toHaveLength(0);
    await host.harness.close();
  });
});

it.each(
  KINDS,
)('a message whose turn failed on another host is left to its sender, on %s', async (kind) => {
  const storage = storageOf(kind);
  const runs: string[] = [];
  const [runner, sender, reader] = [
    new Host(storage, runs),
    new Host(storage, runs),
    new Host(storage, runs),
  ];
  const approve = async (): Promise<void> => {
    for (const call of await runner.harness.pending(THREAD)) {
      await runner.allow(call);
    }
    await runner.harness.waitForIdle();
  };
  await runner.send('m-1');
  expect(await runner.told()).toBe('parked');
  await sender.send('m-2');
  expect(await sender.told(20)).toBe('nothing');
  // The turn of the first message is over, and that of the second waits, on the same host.
  await approve();
  runner.isBroken = true;
  await approve();
  const ran = runs.length;
  expect(ran).toBeGreaterThan(1);

  expect(await sender.told()).toContain('can be sent again');
  for (const { harness } of [
    reader,
    sender,
    runner,
  ]) {
    await quietly(harness.wake());
    await harness.waitForIdle();
  }
  expect(runs).toHaveLength(ran);
  await sender.send('m-2');
  expect(await sender.told()).toBe('parked');
  await Promise.all(
    [
      runner,
      sender,
      reader,
    ].map(({ harness }) => harness.close()),
  );
});
