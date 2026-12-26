/**
 * The message of a parked turn that runs again in the turn of an `interrupt` (spec 23a § New or a
 * copy): no tool that had finished runs again, and a call that waited for a person is asked for anew.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type {
  ContextData,
  DeliveryMode,
  HeldCall,
  Step,
  StorageAdapter,
} from '@noetic-tools/types';
import { SteeringAction } from '@noetic-tools/types';
import { z } from 'zod';
import { inParallel } from '../../src/builders/control-flow-builders';
import { spawn } from '../../src/builders/spawn-builder';
import { callModel } from '../../src/builders/step-builders';
import { hold, tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import type { FakeOpenRouter } from '../_helpers';
import { startFakeOpenRouter } from '../_helpers';
import { until } from './_counted';
import { faulty, leaseElsewhere, storageOf, THREAD } from './_worker';

//#region Helpers

type Flow = Step<ContextData, string, string>;

const EntrySchema = z.looseObject({
  type: z.string().optional(),
  role: z.string().optional(),
  name: z.string().optional(),
  call_id: z.string().optional(),
  output: z.unknown().optional(),
  content: z.unknown().optional(),
});
type Entry = z.infer<typeof EntrySchema>;

const isCall = ({ type }: Entry): boolean => type === 'function_call';
const isResult = ({ type }: Entry): boolean => type === 'function_call_output';
const isReasoning = ({ type }: Entry): boolean => type === 'reasoning';

/** What a provider would refuse in a history. */
function refused(input: ReadonlyArray<Entry>): string[] {
  const calls = input.filter(isCall).map((entry) => entry.call_id);
  const results = input.filter(isResult).map((entry) => entry.call_id);
  return [
    ...calls.filter((id) => !results.includes(id)).map((id) => `${id} has no result`),
    ...results.filter((id) => !calls.includes(id)).map((id) => `${id} is the result of no call`),
    ...input.flatMap((entry, at) => {
      const next = input[at + 1];
      const isLed = next !== undefined && !isReasoning(next) && !isResult(next) && !next.role;
      return isReasoning(entry) && !isLed ? `reasoning at ${at} led to nothing` : [];
    }),
  ];
}

/** Resolves once `isSo()`, or fails. */
async function sees(isSo: () => boolean | Promise<boolean>): Promise<void> {
  assert(await until(isSo, 5e3), 'it never came to that');
}

const servers: FakeOpenRouter[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop();
  }
});

const agent: Flow = callModel<ContextData, string, string>({
  id: 'agent',
  model: 'test/model',
});

/**
 * A thread in which the message `pay` has the model look something up, ask to refund, which waits
 * for approval, and ask a person, whose answer the tool leaves open. It asks again for what it has
 * no call of.
 */
class World {
  readonly storage: StorageAdapter;
  readonly runs: string[] = [];
  readonly server: FakeOpenRouter;
  readonly here: AgentHarness;
  readonly #flow: Flow;
  readonly #refused: string[] = [];

  constructor(kind: 'swap' | 'guarded', flow = agent) {
    this.storage = storageOf(kind);
    this.#flow = flow;
    this.server = startFakeOpenRouter((input) => this.#reply(input));
    servers.push(this.server);
    this.here = this.host();
  }

  #reply(raw: ReadonlyArray<unknown>): unknown[] {
    const input = raw.map((entry) => EntrySchema.parse(entry));
    this.#refused.push(...refused(input));
    const round = this.server.rounds.length;
    const missing = [
      'lookup',
      'refund',
      'ask_person',
    ].filter((name) => !input.some((entry) => entry.name === name));
    // A child is asked with nothing but its own conversation.
    const isInChild = !input.some(({ role }) => role === 'user');
    if ((isInChild || JSON.stringify(input).includes('"pay"')) && missing.length > 0) {
      return missing.flatMap((name) => [
        {
          type: 'reasoning',
          id: `rs_${name}_${round}`,
          summary: [],
        },
        {
          type: 'function_call',
          id: `fc_${name}_${round}`,
          call_id: `${name}_${round}`,
          name,
          arguments: '{}',
          status: 'completed',
        },
      ]);
    }
    return [
      {
        type: 'message',
        id: `msg_${round}`,
        role: 'assistant',
        status: 'completed',
        content: [
          {
            type: 'output_text',
            text: 'done',
            annotations: [],
          },
        ],
      },
    ];
  }

  host(adapter = this.storage): AgentHarness {
    const ran = (name: string): void => {
      this.runs.push(name);
    };
    const shape = {
      input: z.object({}),
      output: z.string(),
    };
    return new AgentHarness({
      name: 'again',
      params: {},
      agentGraph: this.#flow,
      tools: [
        tool({
          name: 'lookup',
          ...shape,
          description: 'Finds something',
          execute: async () => {
            ran('lookup');
            return 'found';
          },
        }),
        tool({
          ...shape,
          name: 'refund',
          description: 'Pays back',
          needsApproval: true,
          execute: async () => {
            ran('refund');
            return 'refunded';
          },
        }),
        tool({
          ...shape,
          name: 'ask_person',
          description: 'Asks a person',
          execute: async () => {
            ran('ask_person');
            return hold<string>({
              request: 'which one?',
            });
          },
        }),
      ],
      approveToolCall: () => ({
        action: SteeringAction.Hold,
      }),
      callModelDefaults: {
        provider: 'openrouter',
        apiKey: 'sk-test',
        baseUrl: this.server.baseUrl,
      },
      environment: {
        storage: {
          adapter,
          park: {
            graceMs: 0,
            autoWake: false,
          },
        },
      },
    });
  }

  /**
   * `pay` ran on another host, which parked its turn. Resolves the call that waits for approval,
   * and what has the record say so: the thread has nothing on it again until then.
   */
  async parkElsewhere(isApproved = false): Promise<{
    refund: HeldCall;
    begin(): Promise<void>;
  }> {
    const link = faulty(this.storage, 'is the last of its host');
    const other = this.host(link.storage);
    await other.execute('pay', {
      ...THREAD,
      messageId: 'm-pay',
    });
    await other.waitForIdle();
    const refund = (await other.pending(THREAD)).find(({ name }) => name === 'refund');
    assert(refund);
    await leaseElsewhere(this.storage, Date.now() + 1e6);
    if (isApproved) {
      void other.execute(allow(refund), THREAD).catch(() => undefined);
      await sees(async () => JSON.stringify(await this.record()).includes('answerReady'));
    }
    link.die();
    const theirs = await this.record();
    await this.storage.delete('session:t');
    return {
      refund,
      begin: () => this.storage.set('session:t', theirs),
    };
  }

  /**
   * `pay` waits on `host`, an interrupt comes, and then `pay` once more: as a plain message it goes
   * ahead of the interrupt, where the first one was, and as a steer behind it. The interrupt is
   * meant for the turn of `pay` that another host `begins`: it opens here too, or is on record.
   */
  async interruptThenPay(
    mode: DeliveryMode,
    begins: () => Promise<void>,
    host = this.here,
  ): Promise<void> {
    await host.execute(mode === 'next-turn' ? 'pay' : 'zero', {
      ...THREAD,
      messageId: mode === 'next-turn' ? 'm-pay' : 'm-0',
    });
    await sees(() => host.getStatus(THREAD).kind === 'generating');
    if (mode !== 'next-turn') {
      await begins();
    }
    await host.execute('stop', {
      ...THREAD,
      messageId: 'm-stop',
      deliveryMode: 'interrupt',
    });
    await host.execute('pay', {
      ...THREAD,
      messageId: 'm-pay',
      deliveryMode: mode,
    });
    await Bun.sleep(5);
    if (mode === 'next-turn') {
      await begins();
    }
  }

  /** A turn of `zero` opens on `host`, and the thread keeps `pay` as a steer for it. */
  async keepSteer(host: AgentHarness): Promise<void> {
    await host.execute('zero', {
      ...THREAD,
      messageId: 'm-0',
    });
    await sees(() => host.getStatus(THREAD).kind === 'generating');
    await Bun.sleep(5);
    await host.execute('pay', {
      ...THREAD,
      messageId: 'm-pay',
      deliveryMode: 'between-rounds',
    });
    await Bun.sleep(5);
  }

  async interrupt(host: AgentHarness): Promise<void> {
    await host.execute('stop', {
      ...THREAD,
      messageId: 'm-stop',
      deliveryMode: 'interrupt',
    });
    await Bun.sleep(5);
  }

  record(): Promise<unknown> {
    return this.storage.get('session:t');
  }

  async settle(host = this.here): Promise<void> {
    await leaseElsewhere(this.storage, 0);
    await host.waitForIdle();
  }

  /** What the model was told of its calls the last time, by the name of the tool. */
  told(): string[] {
    const input = (this.server.rounds.at(-1)?.input ?? []).map((entry) => EntrySchema.parse(entry));
    return input
      .filter(isCall)
      .map(
        ({ name, call_id: id }) =>
          `${name} => ${input.find((entry) => isResult(entry) && entry.call_id === id)?.output}`,
      );
  }

  /** What a provider would have refused of all that the model was sent. */
  get refused(): ReadonlyArray<string> {
    return this.#refused;
  }

  async status(id: string): Promise<string | undefined> {
    const stored = await this.here.getStoredThread('t');
    return stored?.messages?.find((message) => message.id === id)?.status;
  }

  countOf(name: string): number {
    return this.runs.filter((ran) => ran === name).length;
  }
}

/** `storage`, with `act` called before each operation. */
function calling(storage: StorageAdapter, act: () => void): StorageAdapter {
  return new Proxy(storage, {
    get: (target, key) => {
      const operation = Reflect.get(target, key);
      return typeof operation !== 'function'
        ? operation
        : (...args: unknown[]): unknown => {
            act();
            return operation.apply(target, args);
          };
    },
  });
}

const allow = ({ callId, argsHash }: HeldCall) =>
  ({
    type: 'noetic:decision',
    callId,
    argsHash,
    action: 'allow',
  }) as const;

/** Answers all that the thread waits for on `host`, until it waits for nothing. */
async function answerAll(host: AgentHarness): Promise<void> {
  for (let left = 5; left > 0; left -= 1) {
    await host.wake(THREAD).catch(() => undefined);
    await host.waitForIdle();
    for (const held of await host.pending(THREAD)) {
      const { callId, argsHash } = held;
      await host.execute(
        held.reason === 'approval'
          ? allow(held)
          : {
              type: 'noetic:decision',
              callId,
              argsHash,
              output: 'this one',
            },
        THREAD,
      );
      await host.waitForIdle();
    }
  }
}

const SavedSchema = z.looseObject({
  /** The turns that began, those that are over too. */
  executions: z.array(z.string()).default([]),
  turn: z
    .looseObject({
      startedBy: z.string().optional(),
      messageIds: z.array(z.string()),
    })
    .optional(),
});

const FINISHED = 'lookup => found';
const MAY_HAVE_RUN = 'ask_person => Interrupted while it was running. It may have taken effect.';

const CELLS = (
  [
    'swap',
    'guarded',
  ] as const
).flatMap((kind) =>
  (
    [
      'next-turn',
      'next-item',
    ] as const
  ).map((mode) => ({
    kind,
    mode,
  })),
);

//#endregion

describe.each(
  CELLS,
)('the message of a turn that parked elsewhere, which runs again ($kind, $mode)', ({
  kind,
  mode,
}) => {
  it('has what finished, is asked again for what waited, and hears of what may have run', async () => {
    const world = new World(kind);
    const { refund, begin } = await world.parkElsewhere();
    await world.interruptThenPay(mode, begin);
    await world.settle();
    const pending = await world.here.pending(THREAD);
    expect(pending.map(({ name }) => name)).toEqual([
      'refund',
    ]);
    expect(world.told()).toEqual([
      FINISHED,
      MAY_HAVE_RUN,
    ]);
    expect(world.runs).toEqual([
      'lookup',
      'ask_person',
    ]);

    // The answer to the question that is gone comes late.
    await expect(world.here.execute(allow(refund), THREAD)).rejects.toThrow();
    await world.here.waitForIdle();
    expect(world.countOf('refund')).toBe(0);

    assert(pending[0]);
    await world.here.execute(allow(pending[0]), THREAD);
    await world.here.waitForIdle();
    expect(world.runs).toEqual([
      'lookup',
      'ask_person',
      'refund',
    ]);
    expect(world.told()).toEqual([
      FINISHED,
      MAY_HAVE_RUN,
      'refund => refunded',
    ]);
    expect(world.refused).toEqual([]);
    expect(await world.status('m-pay')).toBe('answered');
  });

  it('asks a person again though the call had been approved', async () => {
    const world = new World(kind);
    const { begin } = await world.parkElsewhere(true);
    await world.interruptThenPay(mode, begin);
    await world.settle();
    expect(world.countOf('refund')).toBe(0);
    expect((await world.here.pending(THREAD)).map(({ name }) => name)).toEqual([
      'refund',
    ]);
    await answerAll(world.here);
    expect(world.runs).toEqual([
      'lookup',
      'ask_person',
      'refund',
    ]);
    expect(world.refused).toEqual([]);
  });

  it('runs each tool once when the host dies as it replaces the turn, wherever that is', async () => {
    const wrong: string[] = [];
    let isHit = true;
    let at = 0;
    while (isHit) {
      at += 1;
      const world = new World(kind);
      const { begin } = await world.parkElsewhere();
      const broken = faulty(world.storage, 'is the last of its host');
      const dying = world.host(broken.storage);
      await world.interruptThenPay(mode, async () => undefined, dying);
      await begin();
      broken.arm(at);
      await leaseElsewhere(world.storage, 0);
      await until(() => broken.isHit() || dying.getStatus(THREAD).kind === 'idle', 1e3);
      isHit = broken.isHit();
      broken.die();
      await leaseElsewhere(world.storage, 0);
      if ((await world.status('m-pay')) === 'retry') {
        // Its sender is told to send it once more.
        await world.here.execute('pay', {
          ...THREAD,
          messageId: 'm-pay',
        });
      }
      await answerAll(world.here);
      const came = `${world.runs.toSorted().join()}, ${await world.status('m-pay')}, ${world.refused.join()}`;
      if (came !== 'ask_person,lookup,refund, answered, ') {
        wrong.push(`operation ${at}: ${came}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(at).toBeGreaterThan(10);
  }, 6e4);

  it('is not lost to a second interrupt, whenever that comes, when it comes again', async () => {
    const wrong: string[] = [];
    let isBegun = false;
    let at = 0;
    while (!isBegun) {
      at += 1;
      const world = new World(kind);
      const { begin } = await world.parkElsewhere();
      let left = Number.POSITIVE_INFINITY;
      let second: Promise<void> | undefined;
      let onRecord: Promise<unknown> | undefined;
      const host = world.host(
        calling(world.storage, () => {
          left -= 1;
          if (left !== 0) {
            return;
          }
          onRecord = world.record();
          second = host.execute('stop more', {
            ...THREAD,
            messageId: 'm-stop-2',
            deliveryMode: 'interrupt',
          });
        }),
      );
      await world.interruptThenPay(mode, begin, host);
      left = at;
      await leaseElsewhere(world.storage, 0);
      await sees(() => second !== undefined);
      // From when the turn of the first interrupt is on record, the second one stops that turn.
      const { turn } = SavedSchema.parse(await onRecord);
      isBegun = (turn?.startedBy ?? turn?.messageIds[0]) === 'm-stop';
      await second;
      await host.waitForIdle();
      await answerAll(host);
      const came = `${world.runs.toSorted().join()}, ${await world.status('m-pay')}, ${await world.status('m-stop')}`;
      // Its write can have been under way already: the second then stopped a turn like any other.
      const { executions } = SavedSchema.parse(await world.record());
      const isStopped = came.endsWith(', dropped, dropped') && executions.length === 3;
      if (!isBegun && !isStopped && came !== 'ask_person,lookup,refund, answered, answered') {
        wrong.push(`operation ${at}: ${came}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(at).toBeGreaterThan(10);
  }, 6e4);

  it('goes on past an interrupt sent before its turn began, until a second one stops that', async () => {
    const seen = new Set<string>();
    let isSent = true;
    let at = 0;
    while (isSent) {
      at += 1;
      const world = new World(kind);
      const { begin } = await world.parkElsewhere();
      let left = Number.POSITIVE_INFINITY;
      let second: Promise<void> | undefined;
      const host = world.host(
        calling(world.storage, () => {
          left -= 1;
          if (left === 0) {
            second = host.execute('stop more', {
              ...THREAD,
              messageId: 'm-stop-2',
              deliveryMode: 'interrupt',
            });
          }
        }),
      );
      await world.keepSteer(host);
      await world.interrupt(host);
      await begin();
      left = at;
      await world.settle(host);
      isSent = second !== undefined;
      // What storage is asked from here on is not of that delivery.
      left = Number.POSITIVE_INFINITY;
      await second;
      await host.waitForIdle();
      await answerAll(host);
      const { runs } = world;
      const came = [
        isSent,
        runs.toSorted().join(),
        await world.status('m-pay'),
        await world.status('m-stop'),
      ];
      seen.add(came.join(' '));
    }
    expect([
      ...seen,
    ]).toEqual([
      'true ask_person,lookup dropped answered',
      // The turn went on by then: what it had finished stays in the conversation, and is taken up from there.
      'true ask_person,lookup,refund dropped answered',
      'false ask_person,lookup,refund answered answered',
    ]);
    expect(at).toBeGreaterThan(10);
  }, 6e4);

  it('runs no finished tool twice when storage fails as the interrupt marks the turn', async () => {
    const wrong: string[] = [];
    const seen = new Set<string>();
    let isHit = true;
    for (let at = 1; isHit; at += 1) {
      const world = new World(kind);
      const { begin } = await world.parkElsewhere();
      const broken = faulty(world.storage, 'fails');
      const host = world.host(broken.storage);
      await world.keepSteer(host);
      // The other host took the steer up, and parked.
      await begin();
      broken.arm(at);
      const sent = await host
        .execute('stop', {
          ...THREAD,
          messageId: 'm-stop',
          deliveryMode: 'interrupt',
        })
        .then(
          () => 'taken',
          () => 'refused',
        );
      await Bun.sleep(5);
      isHit = broken.isHit();
      broken.disarm();
      await world.settle(host);
      await answerAll(host);
      const status = await world.status('m-pay');
      const came = `${sent}, ${world.runs.toSorted().join()}, ${status}, ${world.refused.join()}`;
      // It goes with its turn once that is marked, and otherwise runs again with what had finished.
      const isRight =
        came.endsWith(', ask_person,lookup, dropped, ') ||
        came === 'taken, ask_person,lookup,refund, answered, ';
      if (!isRight) {
        wrong.push(`operation ${at}: ${came}`);
      }
      seen.add(String(status));
    }
    expect([
      ...seen,
    ]).toEqual([
      'dropped',
      'answered',
    ]);
    expect(wrong).toEqual([]);
  }, 3e4);

  it.each([
    [
      'child',
      spawn<ContextData, string, string>({
        id: 'child',
        child: agent,
      }),
    ],
    [
      'path',
      inParallel<ContextData, string, string>({
        id: 'paths',
        mode: 'all',
        paths: () => [
          agent,
        ],
        merge: ([only]) => String(only),
      }),
    ],
  ])('asks again for a call that waited in a %s', async (_where, flow) => {
    const world = new World(kind, flow);
    const { begin } = await world.parkElsewhere();
    await world.interruptThenPay(mode, begin);
    await world.settle();
    expect((await world.here.pending(THREAD)).map(({ name }) => name)).toContain('refund');
    await answerAll(world.here);
    expect(world.countOf('refund')).toBe(1);
    expect(world.refused).toEqual([]);
    expect(await world.status('m-pay')).toBe('answered');
  });
});
