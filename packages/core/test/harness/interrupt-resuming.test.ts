/**
 * An `interrupt` that lands while a cut turn is about to resume keeps that turn's message, and
 * what the turn had done (spec 08 § Delivery Modes, spec 23a § New or a copy).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type {
  ContextData,
  ExecuteOptions,
  HeldCall,
  Step,
  StorageAdapter,
  Tool,
} from '@noetic-tools/types';
import { createMessage, SteeringAction } from '@noetic-tools/types';
import { z } from 'zod';
import { inParallel } from '../../src/builders/control-flow-builders';
import { loop } from '../../src/builders/loop-builder';
import { spawn } from '../../src/builders/spawn-builder';
import { callModel } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import { until } from '../../src/until/predicates';
import type { FakeOpenRouter } from '../_helpers';
import { startFakeOpenRouter } from '../_helpers';
import { HeldSchema } from './_stored-thread';
import { leaseElsewhere, storageOf, THREAD } from './_worker';

//#region Helpers

/** Some providers give calls ids that come again: `callId`. */
const call = (name: string, itemId = name, callId = `call_${name}`): unknown => ({
  type: 'function_call',
  id: `fc_${itemId}`,
  call_id: callId,
  name,
  arguments: '{}',
  status: 'completed',
});

const answer = (text: string, id = text): unknown[] => [
  {
    type: 'message',
    id: `msg_${id}`,
    role: 'assistant',
    status: 'completed',
    content: [
      {
        type: 'output_text',
        text,
        annotations: [],
      },
    ],
  },
];

const EntrySchema = z.union([
  z
    .object({
      type: z.literal('function_call'),
      name: z.string(),
    })
    .transform(({ name }) => `calls ${name}`),
  z
    .object({
      type: z.literal('function_call_output'),
      output: z.string(),
    })
    .transform(({ output }) => `=> ${output}`),
  z
    .object({
      role: z.string(),
      content: z.union([
        z.string(),
        z
          .array(
            z.object({
              text: z.string(),
            }),
          )
          .transform((parts) => parts.map(({ text }) => text).join('')),
      ]),
    })
    .transform(({ role, content }) => `${role}: ${content}`),
]);

/** What the model was asked with, one line for each entry. */
const told = (input: ReadonlyArray<unknown>): string[] =>
  input.map((entry) => EntrySchema.parse(entry));

/** Resolves once `isSo()`, or fails. */
async function sees(isSo: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let tries = 0; !(await isSo()); tries += 1) {
    assert(tries < 1e3, `never: ${what}`);
    await Bun.sleep(2);
  }
}

const servers: FakeOpenRouter[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop();
  }
});

type Flow = Step<ContextData, string, string>;

const agent = (id = 'agent'): Flow =>
  callModel<ContextData, string, string>({
    id,
    model: 'test/model',
  });

/** The options of a steer. */
const steering = (messageId: string): ExecuteOptions => ({
  ...THREAD,
  messageId,
  deliveryMode: 'between-rounds',
});

/** What the model says, one for each time it is asked. */
type Replies = ReadonlyArray<unknown[] | 'hangs' | 'fails'>;

/** A host that can die: storage no longer answers it then. */
interface Host {
  readonly harness: AgentHarness;
  die(): void;
}

/** A thread that hosts die in, and `here` takes up. */
class World {
  readonly server: FakeOpenRouter;
  readonly storage: StorageAdapter;
  /** The tools that ran, each time. */
  readonly runs: string[] = [];
  readonly here: AgentHarness;
  readonly #flow: Flow;
  readonly #graceMs: number;
  /** What `again` waits for each time it runs. */
  gate: Promise<void> = Promise.resolve();
  /** Runs before each write of `next` to `key` that is conditional on what is there. */
  onSwap?: (key: string, next: unknown) => Promise<void>;

  constructor(isGuarded: boolean, replies: Replies, flow: Flow = agent(), graceMs = 0) {
    this.#graceMs = graceMs;
    this.storage = storageOf(isGuarded ? 'guarded' : 'swap');
    const swap = this.storage.swap?.bind(this.storage);
    assert(swap);
    this.storage.swap = async (key, prev, next) => {
      await this.onSwap?.(key, next);
      return swap(key, prev, next);
    };
    this.#flow = flow;
    this.server = startFakeOpenRouter(() => {
      const reply = replies[this.server.rounds.length - 1];
      return typeof reply === 'object' ? reply : [];
    });
    for (const [i, reply] of replies.entries()) {
      if (reply === 'hangs') {
        this.server.hangAt.add(i + 1);
      }
      if (reply === 'fails') {
        this.server.incompleteAt.add(i + 1);
      }
    }
    servers.push(this.server);
    this.here = this.#host().harness;
  }

  made(
    name: string,
    execute: () => Promise<string>,
    gates: Pick<Tool, 'needsApproval' | 'durable'> = {},
  ): Tool {
    return tool({
      name,
      description: name,
      input: z.object({}),
      output: z.string(),
      ...gates,
      execute: () => {
        this.runs.push(name);
        return execute();
      },
    });
  }

  /** `ask` is what storage does for each kind of operation. */
  #host(ask = (key: string | symbol): unknown => Reflect.get(this.storage, key)): Host {
    let isDead = false;
    const adapter = new Proxy(this.storage, {
      get: (_target, key) => (isDead ? () => new Promise(() => undefined) : ask(key)),
    });
    const harness: AgentHarness = new AgentHarness({
      name: 'resuming',
      params: {},
      agentGraph: this.#flow,
      tools: [
        this.made('lookup', async () => 'found'),
        this.made('whoami', async () => {
          const stored = await this.here.getStoredThread('t');
          return `for ${stored?.turn?.resourceId}`;
        }),
        this.made('nudge', async () => {
          await harness.execute('s-1', steering('s-1'));
          return 'nudged';
        }),
        // It is run again by whoever resumes its turn.
        this.made(
          'again',
          async () => {
            await this.gate;
            return 'ran';
          },
          {
            durable: false,
          },
        ),
        this.made('hang', () => new Promise(() => undefined)),
        this.made('hang_durable', () => new Promise(() => undefined), {
          durable: true,
        }),
        this.made('hang_approved', () => new Promise(() => undefined), {
          needsApproval: true,
        }),
        this.made('refund', async () => 'refunded', {
          needsApproval: true,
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
            graceMs: this.#graceMs,
            autoWake: false,
          },
        },
      },
    });
    return {
      harness,
      die: () => {
        isDead = true;
      },
    };
  }

  /** `m-1` runs on a host until `isThen()`, when that dies. Another one has the lease by then. */
  async cut(
    isThen: () => boolean | Promise<boolean>,
    {
      steer,
      ...options
    }: ExecuteOptions & {
      /** Sent to the turn just before its host dies. */
      steer?: string;
    } = {},
  ): Promise<void> {
    const { harness, die } = this.#host();
    await harness.execute('one', {
      ...THREAD,
      messageId: 'm-1',
      ...options,
    });
    await sees(isThen, 'the turn got that far');
    if (steer) {
      await harness.execute(steer, steering(steer));
    }
    die();
    await leaseElsewhere(this.storage, Date.now() + 1e6);
  }

  /** `m-1` asks for approval, a person gives it, and the host that takes the turn up then dies. */
  async cutOnceApproved(isThen?: () => boolean): Promise<HeldCall> {
    const parked = async () => (await this.record()).turn?.parked !== undefined;
    await this.cut(parked);
    const [held] = await this.held();
    assert(held);
    const { harness, die } = this.#host();
    await harness.execute(allow(held), THREAD);
    if (isThen) {
      await leaseElsewhere(this.storage, 0);
      await sees(isThen, 'the approved call got that far');
    }
    die();
    await leaseElsewhere(this.storage, Date.now() + 1e6);
    await this.amendTurn(({ parked: _parked, answerReady: _ready, ...turn }) => turn);
    return held;
  }

  /**
   * `m-1` ran on another host, which parked its turn: resolves the record of that. The thread has
   * nothing on record again, as before that turn began.
   */
  async parkedElsewhere(): Promise<SavedThread> {
    await this.cut(async () => (await this.record()).turn?.parked !== undefined);
    const theirs = await this.record();
    await this.storage.delete('session:t');
    return theirs;
  }

  /** A turn opens here, of `m-0` unless a wake has begun one, and the thread keeps `m-1` as a steer. */
  async waitWithSteer(isOfMessage = true): Promise<void> {
    if (isOfMessage) {
      await this.here.execute('zero', {
        ...THREAD,
        messageId: 'm-0',
      });
    }
    await sees(() => this.here.getStatus(THREAD).kind === 'generating', 'the turn opens');
    await Bun.sleep(5);
    await this.here.execute('one', steering('m-1'));
    await Bun.sleep(5);
  }

  /** Has the record say something else of the turn on it. */
  async amendTurn(change: (turn: SavedTurn) => SavedTurn): Promise<void> {
    const { turn, ...record } = await this.record();
    assert(turn);
    await this.storage.set('session:t', {
      ...record,
      turn: change(turn),
    });
  }

  async record(): Promise<SavedThread> {
    return (await this.storage.get<SavedThread>('session:t')) ?? {};
  }

  /** `m-1` comes again here, and waits for the lease. */
  async resend(options?: ExecuteOptions): Promise<void> {
    await this.here.execute('one', {
      ...THREAD,
      messageId: 'm-1',
      ...options,
    });
    await sees(() => this.here.getStatus(THREAD).kind === 'generating', 'the turn opens');
    await Bun.sleep(5);
  }

  interrupt(options?: ExecuteOptions, harness = this.here): Promise<void> {
    return harness.execute('two', {
      ...THREAD,
      messageId: 'm-2',
      deliveryMode: 'interrupt',
      ...options,
    });
  }

  /** An interrupt comes to a host that dies before it can replace the turn. */
  async interruptElsewhere(): Promise<void> {
    const { harness, die } = this.#host();
    await this.interrupt(
      {
        messageId: 'm-3',
      },
      harness,
    );
    await Bun.sleep(5);
    die();
  }

  /** The cut turn resumes here, and is live. */
  async goOn(): Promise<void> {
    await leaseElsewhere(this.storage, 0);
    await this.here.execute('one', {
      ...THREAD,
      messageId: 'm-1',
    });
  }

  /** An interrupt lands while `again` runs in the turn that `starts` here. */
  async stopInAgain(starts: () => Promise<void>): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.gate = promise;
    const ran = this.runs.length;
    await starts();
    await sees(() => this.runs.length > ran, 'again runs');
    await this.interrupt();
    await Bun.sleep(5);
    resolve();
    await this.here.waitForIdle();
  }

  /** The cut turn resumes here, and an interrupt comes after `at` storage operations. Resolves whether it had so many. */
  async interruptAfter(at: number): Promise<boolean> {
    let count = 0;
    let sending: Promise<void> | undefined;
    const { storage } = this;
    const here = this.#host((key) => {
      const act = Reflect.get(storage, key);
      return typeof act !== 'function'
        ? act
        : async (...args: unknown[]) => {
            const result = await act.apply(storage, args);
            count += 1;
            if (count === at) {
              sending = this.interrupt(undefined, here);
            }
            return result;
          };
    }).harness;
    await leaseElsewhere(storage, 0);
    await here.execute('one', {
      ...THREAD,
      messageId: 'm-1',
    });
    await here.waitForIdle();
    const isSent = sending !== undefined;
    // Storage can be asked once more after the turn: what is sent then is another's.
    count = at;
    await sending;
    await here.waitForIdle();
    return isSent;
  }

  /** The lease is free, and all that waits runs. */
  async settle(): Promise<void> {
    await leaseElsewhere(this.storage, 0);
    await this.here.waitForIdle();
  }

  /** `m-1` comes again, an interrupt follows while it waits, and both run. */
  async interruptResuming(options?: ExecuteOptions): Promise<void> {
    await this.resend();
    await this.interrupt(options);
    await this.settle();
  }

  /** `interruptResuming()`, with what the model was asked, when `name` ran once and nothing is held. */
  async interruptedOnce(name: string): Promise<string[]> {
    await this.interruptResuming();
    expect(this.runs).toEqual([
      name,
    ]);
    expect(await this.held()).toEqual([]);
    return this.asked();
  }

  async statuses(): Promise<Record<string, string>> {
    const stored = await this.here.getStoredThread('t');
    return Object.fromEntries(
      (stored?.messages ?? []).map(({ id, status }) => [
        id,
        status,
      ]),
    );
  }

  /** What the model was asked with, the last time or in `round`. */
  asked(round = this.server.rounds.length): string[] {
    return told(this.server.rounds[round - 1]?.input ?? []);
  }

  held(): Promise<HeldCall[]> {
    return this.here.pending(THREAD);
  }
}

type SavedTurn = Record<string, unknown>;

/** The part of a thread's record that these tests read. */
interface SavedThread {
  turn?: SavedTurn;
}

const allow = ({ callId, argsHash }: HeldCall) =>
  ({
    type: 'noetic:decision',
    callId,
    argsHash,
    action: 'allow',
  }) as const;

const BOTH_ANSWERED = {
  'm-1': 'answered',
  'm-2': 'answered',
};

//#endregion

describe.each([
  [
    'swap',
    false,
  ],
  [
    'swapGuarded',
    true,
  ],
] satisfies Array<
  [
    string,
    boolean,
  ]
>)('an interrupt while a cut turn is about to resume (%s)', (_name, isGuarded) => {
  it('keeps the rounds that the turn had finished, and runs none of them again', async () => {
    const world = new World(isGuarded, [
      [
        call('lookup'),
      ],
      'hangs',
      answer('done'),
    ]);
    await world.cut(() => world.server.rounds.length === 2);
    await world.interruptResuming();
    expect(world.asked()).toEqual([
      'user: one',
      'calls lookup',
      '=> found',
      'user: two',
    ]);
    expect(world.runs).toEqual([
      'lookup',
    ]);
    expect(await world.statuses()).toEqual(BOTH_ANSWERED);
  });

  it('says of a call that was running that it may have run, and keeps the result of the one beside it', async () => {
    const world = new World(isGuarded, [
      [
        call('lookup'),
        call('hang'),
      ],
      answer('done'),
    ]);
    await world.cut(async () => {
      await Bun.sleep(20);
      return world.runs.length === 2;
    });
    await world.interruptResuming();
    expect(world.asked()).toEqual([
      'user: one',
      'calls lookup',
      'calls hang',
      '=> found',
      '=> Interrupted while it was running. It may have taken effect.',
      'user: two',
    ]);
    expect(world.runs).toEqual([
      'lookup',
      'hang',
    ]);
  });

  it('says the same of an approved call that was running, and leaves none for a person', async () => {
    const world = new World(isGuarded, [
      [
        call('hang_approved'),
      ],
      answer('done'),
    ]);
    await world.cutOnceApproved(() => world.runs.length === 1);
    expect(await world.interruptedOnce('hang_approved')).toEqual([
      'user: one',
      'calls hang_approved',
      '=> Interrupted while it was running. It may have taken effect.',
      'user: two',
    ]);
  });

  it('says the same of a durable call that was running, and leaves none for a person', async () => {
    const world = new World(isGuarded, [
      [
        call('hang_durable'),
      ],
      answer('done'),
    ]);
    await world.cut(() => world.runs.length === 1);
    expect(await world.interruptedOnce('hang_durable')).toEqual([
      'user: one',
      'calls hang_durable',
      '=> Interrupted while it was running. It may have taken effect.',
      'user: two',
    ]);
  });

  it('leaves out a call that no one has approved', async () => {
    const world = new World(isGuarded, [
      [
        call('refund'),
      ],
      answer('done'),
    ]);
    await world.cut(async () => (await world.record()).turn?.parked !== undefined);
    await world.amendTurn(({ parked: _parked, ...turn }) => turn);
    await world.interruptResuming();
    expect(world.asked()).toEqual([
      'user: one',
      'user: two',
    ]);
    expect(await world.held()).toEqual([]);
  });

  it('says of a call that the resumed turn had not got back to that it may have run', async () => {
    const world = new World(isGuarded, [
      [
        call('again'),
        call('hang'),
      ],
      answer('done'),
    ]);
    await world.cut(() => world.runs.includes('hang'));
    await world.stopInAgain(() => world.goOn());
    expect(world.asked()).toEqual([
      'user: one',
      'calls again',
      'calls hang',
      '=> ran',
      '=> Interrupted while it was running. It may have taken effect.',
      'user: two',
    ]);
    expect(world.runs).toEqual([
      'again',
      'hang',
      'again',
    ]);
  });

  it('says of a call that the only run of its turn had not got to that it did not run', async () => {
    const world = new World(isGuarded, [
      [
        call('again'),
        call('hang'),
      ],
      answer('done'),
    ]);
    await world.stopInAgain(() =>
      world.here.execute('one', {
        ...THREAD,
        messageId: 'm-1',
      }),
    );
    expect(world.asked()).toEqual([
      'user: one',
      'calls again',
      'calls hang',
      '=> ran',
      '=> Cancelled before it ran.',
      'user: two',
    ]);
    expect(world.runs).toEqual([
      'again',
    ]);
  });

  it('says of a durable call held in a live turn, since it may have run, that it may have', async () => {
    const world = new World(
      isGuarded,
      [
        [
          call('hang_durable'),
        ],
        answer('done'),
      ],
      agent(),
      1e6,
    );
    await world.cut(() => world.runs.length === 1);
    await world.goOn();
    await sees(async () => (await world.held()).length === 1, 'the call is held');
    await world.interrupt();
    await world.here.waitForIdle();
    expect(world.asked()).toEqual([
      'user: one',
      'calls hang_durable',
      '=> Interrupted while it was running. It may have taken effect.',
      'user: two',
    ]);
    expect(world.runs).toEqual([
      'hang_durable',
    ]);
    expect(await world.held()).toEqual([]);
  });

  it('has a steer that waited with it on record before that skips a call of its own turn', async () => {
    const replies = [
      [
        call('refund'),
      ],
      answer('done'),
    ];
    const world = new World(isGuarded, replies);
    const { here, storage } = world;
    await leaseElsewhere(storage);
    await here.execute('steer', steering('s-1'));
    await Bun.sleep(5);
    await world.interrupt();
    // Another host was sent the interrupt too, and has parked its turn since.
    const other = new World(isGuarded, replies);
    await other.cut(async () => (await other.record()).turn?.parked !== undefined, {
      messageId: 'm-2',
    });
    for (const key of await other.storage.list('')) {
      await storage.set(key, await other.storage.get(key));
    }
    const isOnRecord: boolean[] = [];
    world.onSwap = async (key, next) => {
      if (key.includes(':held:') && HeldSchema.safeParse(next).data?.closed) {
        isOnRecord.push(JSON.stringify(await storage.get('session:t')).includes('"s-1"'));
      }
    };
    await world.settle();
    expect(isOnRecord).toEqual([
      true,
    ]);
    expect(world.asked()).toEqual([
      'user: one',
      'calls refund',
      '=> Skipped: a new message arrived before this tool call ran.',
      'user: steer',
    ]);
    expect(world.runs).toEqual([]);
  });

  // `m-2` is sent after each storage operation of the resumed turn, until that is over.
  it('keeps all that had finished, whenever it lands in the resumed turn', async () => {
    const flow = loop<ContextData, string, string>({
      id: 'twice',
      steps: [
        agent(),
      ],
      until: until.maxSteps(2),
    });
    const done = [
      'user: one',
      'assistant: first',
      'calls lookup',
      '=> found',
    ];
    let isSent = true;
    let at = 0;
    while (isSent) {
      at += 1;
      const world = new World(
        isGuarded,
        [
          answer('first'),
          [
            call('lookup'),
          ],
          'hangs',
          answer('second'),
          answer('third'),
          answer('fourth'),
        ],
        flow,
      );
      await world.cut(() => world.server.rounds.length === 3);
      isSent = await world.interruptAfter(at);
      expect(world.runs).toEqual([
        'lookup',
      ]);
      // Once live, the second step has its input there too, and what it then says.
      const isLive = (line: string): boolean =>
        line === 'user: first' || line === 'assistant: second';
      const asked = world.asked().filter((line) => !isLive(line));
      expect({
        at,
        asked: asked.slice(0, 5),
      }).toEqual({
        at,
        asked: isSent
          ? [
              ...done,
              'user: two',
            ]
          : done,
      });
    }
    expect(at).toBeGreaterThan(30);
  });

  it('keeps the result of a call whose id an earlier turn had too, whenever it lands', async () => {
    const wrong: string[] = [];
    let isSent = true;
    let tried = 0;
    for (let at = 1; isSent && at < 80; at += 1) {
      const world = new World(isGuarded, [
        [
          call('lookup', 'a', 'tool_0'),
        ],
        answer('first'),
        [
          call('lookup', 'b', 'tool_0'),
        ],
        'hangs',
        answer('x'),
        answer('y'),
        answer('z'),
      ]);
      await world.here.execute('zero', {
        ...THREAD,
        messageId: 'm-0',
      });
      await world.here.waitForIdle();
      await world.cut(() => world.server.rounds.length === 4);
      isSent = await world.interruptAfter(at);
      const asked = world.asked().filter((line) => line === 'calls lookup' || line === '=> found');
      if (asked.join() !== 'calls lookup,=> found,calls lookup,=> found') {
        wrong.push(`after ${at}: ${asked.join()}`);
      }
      tried = at;
    }
    expect(wrong).toEqual([]);
    expect(tried).toBeGreaterThan(5);
  }, 6e4);

  it('keeps an answer whose id an earlier one of the turn had too, whenever it lands', async () => {
    const flow = loop<ContextData, string, string>({
      id: 'twice',
      steps: [
        agent(),
      ],
      until: until.maxSteps(2),
    });
    /** What the model is asked in the end, when the second answer has `id`. */
    const askedWith = async (id: string, at: number) => {
      const world = new World(
        isGuarded,
        [
          answer('first'),
          'hangs',
          answer('second', id),
          answer('third'),
        ],
        flow,
      );
      await world.cut(() => world.server.rounds.length === 2);
      const isSent = await world.interruptAfter(at);
      return {
        isSent,
        asked: world.asked(),
      };
    };
    let isSent = true;
    let at = 0;
    while (isSent) {
      at += 1;
      const [own, same] = await Promise.all([
        askedWith('second', at),
        askedWith('first', at),
      ]);
      expect({
        at,
        ...same,
      }).toEqual({
        at,
        ...own,
      });
      isSent = own.isSent;
    }
    expect(at).toBeGreaterThan(30);
  }, 6e4);

  it('keeps a result for each of two calls of the turn with one id, the second one cut off', async () => {
    const world = new World(isGuarded, [
      [
        call('lookup', 'a', 'tool_0'),
      ],
      [
        call('again', 'b', 'tool_0'),
        call('hang'),
      ],
      answer('done'),
    ]);
    await world.cut(() => world.runs.includes('hang'));
    await world.stopInAgain(() => world.goOn());
    expect(world.asked()).toEqual([
      'user: one',
      'calls lookup',
      '=> found',
      'calls again',
      'calls hang',
      '=> ran',
      '=> Interrupted while it was running. It may have taken effect.',
      'user: two',
    ]);
  });

  it('keeps the recorded result of a call that the resumed turn had not got back to', async () => {
    const world = new World(isGuarded, [
      [
        call('again'),
        call('lookup'),
        call('hang'),
      ],
      answer('done'),
    ]);
    await world.cut(() => world.runs.includes('hang'));
    await world.stopInAgain(() => world.goOn());
    expect(world.asked()).toEqual([
      'user: one',
      'calls again',
      'calls lookup',
      'calls hang',
      '=> ran',
      '=> found',
      '=> Interrupted while it was running. It may have taken effect.',
      'user: two',
    ]);
  });

  it('drops a copy of the message of a parked turn that was sent before it, with the turn', async () => {
    const world = new World(isGuarded, [
      [
        call('lookup'),
        call('refund'),
      ],
      answer('done'),
    ]);
    await world.cut(async () => (await world.record()).turn?.parked !== undefined);
    await world.interruptResuming();
    expect(world.asked()).toEqual([
      'user: two',
    ]);
    expect(await world.statuses()).toEqual({
      'm-1': 'dropped',
      'm-2': 'answered',
    });
  });

  it('keeps what a parked turn had finished whose message another interrupt follows', async () => {
    const world = new World(isGuarded, [
      [
        call('lookup'),
        call('refund'),
      ],
      answer('done'),
    ]);
    await world.cut(async () => (await world.record()).turn?.parked !== undefined);
    // This one gives the turn up, and its host dies. Another interrupt follows the message here.
    await world.interruptElsewhere();
    await world.interruptResuming();
    expect(world.asked()).toEqual([
      'user: one',
      'calls lookup',
      '=> found',
      'user: two',
    ]);
    expect(world.runs).toEqual([
      'lookup',
    ]);
    expect(await world.statuses()).toMatchObject(BOTH_ANSWERED);
  });

  it('leaves a turn that began elsewhere since and parked, and runs after it', async () => {
    const world = new World(isGuarded, [
      [
        call('lookup'),
        call('refund'),
      ],
      answer('done'),
      answer('stopped'),
    ]);
    const theirs = await world.parkedElsewhere();
    await world.waitWithSteer();
    await world.interrupt();
    await world.storage.set('session:t', theirs);
    await world.settle();
    const [held] = await world.held();
    assert(held);
    expect(world.runs).toEqual([
      'lookup',
    ]);
    // Nobody asked for that turn to stop: it goes on with what it had finished, and the answer.
    await world.here.execute(allow(held), THREAD);
    await world.here.waitForIdle();
    expect(world.runs).toEqual([
      'lookup',
      'refund',
    ]);
    expect(await world.held()).toEqual([]);
    expect(await world.statuses()).toEqual({
      'm-0': 'answered',
      ...BOTH_ANSWERED,
    });
  });

  it('has the turn that parked elsewhere go with its message, while a wake of the one before waits', async () => {
    const world = new World(isGuarded, [
      [
        call('lookup'),
        call('refund'),
      ],
      answer('done'),
    ]);
    const theirs = await world.parkedElsewhere();
    await world.storage.set('session:t', {
      items: [],
      turn: {
        executionId: 'before',
        messageIds: [
          'm-0',
        ],
        inputItems: [],
      },
    });
    const woken = world.here.wake(THREAD).catch(() => undefined);
    await world.waitWithSteer(false);
    await world.storage.set('session:t', theirs);
    await world.interrupt();
    expect((await world.record()).turn?.sentAgain).toEqual([]);
    await world.settle();
    await woken;
    expect(world.asked()).toEqual([
      'user: two',
    ]);
    expect(world.runs).toEqual([
      'lookup',
    ]);
    expect(await world.statuses()).toMatchObject({
      'm-1': 'dropped',
      'm-2': 'answered',
    });
  });

  it('keeps the steps that the turn had finished, in their order', async () => {
    const twice = loop<ContextData, string, string>({
      id: 'twice',
      steps: [
        agent(),
      ],
      until: until.maxSteps(2),
    });
    const world = new World(
      isGuarded,
      [
        answer('first'),
        [
          call('lookup'),
        ],
        'hangs',
        answer('third'),
        answer('fourth'),
      ],
      twice,
    );
    await world.cut(() => world.server.rounds.length === 3);
    await world.interruptResuming();
    expect(world.asked(4)).toEqual([
      'user: one',
      'assistant: first',
      'calls lookup',
      '=> found',
      'user: two',
    ]);
    expect(world.runs).toEqual([
      'lookup',
    ]);
  });

  const APART: Record<string, Flow> = {
    'a spawned child': spawn<ContextData, string, string>({
      id: 'child',
      child: loop<ContextData, string, string>({
        id: 'twice',
        steps: [
          agent(),
        ],
        until: until.maxSteps(2),
      }),
    }),
    'a parallel path': inParallel<ContextData, string, string>({
      id: 'paths',
      mode: 'all',
      paths: () => [
        loop<ContextData, string, string>({
          id: 'twice',
          steps: [
            agent(),
          ],
          until: until.maxSteps(2),
        }),
      ],
      merge: ([text]) => String(text),
    }),
  };
  it.each(
    Object.entries(APART),
  )('leaves out what %s had said: it is not in the conversation', async (_what, flow) => {
    const world = new World(
      isGuarded,
      [
        answer('apart'),
        'hangs',
        answer('a'),
        answer('b'),
      ],
      flow,
    );
    await world.cut(() => world.server.rounds.length === 2);
    await world.interruptResuming();
    const { items } = await world.here.getAgentResponse(THREAD);
    expect(JSON.stringify(items)).not.toContain('apart');
    expect(await world.statuses()).toEqual(BOTH_ANSWERED);
  });

  it('runs no approved call of the turn, and holds the call when the model asks for it again', async () => {
    const world = new World(isGuarded, [
      [
        call('lookup'),
        call('refund'),
      ],
      [
        call('refund'),
      ],
      answer('done'),
    ]);
    const old = await world.cutOnceApproved();
    await world.interruptResuming();
    expect(world.asked()).toEqual([
      'user: one',
      'calls lookup',
      '=> found',
      'user: two',
    ]);
    expect(world.runs).toEqual([
      'lookup',
    ]);
    const [held, ...others] = await world.held();
    assert(held);
    expect(others).toEqual([]);
    // Approved for the turn that is gone: this one is asked about anew.
    expect(old.callId).toBe(held.callId);
    await world.here.execute(allow(held), THREAD);
    await world.here.waitForIdle();
    expect(world.runs).toEqual([
      'lookup',
      'refund',
    ]);
    expect(await world.statuses()).toEqual(BOTH_ANSWERED);
  });

  it("takes none of the options of the turn's sender", async () => {
    const world = new World(isGuarded, [
      [
        call('own'),
      ],
      'hangs',
      [
        call('whoami'),
      ],
      answer('done'),
    ]);
    const options: ExecuteOptions = {
      resourceId: 'ann',
      tools: [
        world.made('own', async () => "ann's"),
      ],
    };
    await world.cut(() => world.server.rounds.length === 2, options);
    await world.resend(options);
    await world.interrupt({
      resourceId: 'bob',
    });
    await world.settle();
    expect(world.asked()).toEqual([
      'user: one',
      'calls own',
      "=> ann's",
      'user: two',
      'calls whoami',
      '=> for bob',
    ]);
    expect(world.server.rounds.map(({ tools }) => tools.includes('own'))).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });

  it('tells its sender the answer to the interrupt, then and when it comes again', async () => {
    const world = new World(isGuarded, [
      [
        call('lookup'),
      ],
      'hangs',
      answer('done'),
    ]);
    await world.cut(() => world.server.rounds.length === 2);
    await world.resend();
    const response = world.here.getAgentResponse(THREAD);
    await world.interrupt();
    await world.settle();
    expect((await response).text).toBe('done');
    await world.here.execute('one', {
      ...THREAD,
      messageId: 'm-1',
    });
    expect(await world.here.getAgentResponse(THREAD)).toMatchObject({
      text: 'done',
      replayed: true,
    });
    expect(world.server.rounds.length).toBe(3);
  });

  it('keeps what a turn that failed had finished, too', async () => {
    const world = new World(isGuarded, [
      [
        call('lookup'),
      ],
      'fails',
      answer('done'),
    ]);
    await world.cut(async () => (await world.record()).turn?.stopped !== undefined);
    await world.interruptResuming();
    expect(world.asked()).toEqual([
      'user: one',
      'calls lookup',
      '=> found',
      'user: two',
    ]);
    expect(world.runs).toEqual([
      'lookup',
    ]);
    expect(await world.statuses()).toEqual(BOTH_ANSWERED);
  });

  it('keeps every message of the turn, when one of them comes again', async () => {
    const world = new World(isGuarded, [
      [
        call('lookup'),
      ],
      'hangs',
      answer('done'),
    ]);
    await world.cut(() => world.server.rounds.length === 2);
    await world.amendTurn(({ inputItems, ...turn }) => ({
      ...turn,
      messageIds: [
        'm-0',
        'm-1',
      ],
      inputItems: [
        createMessage('zero', 'user'),
        ...z.array(z.unknown()).parse(inputItems),
      ],
    }));
    await world.interruptResuming();
    expect(world.asked()).toEqual([
      'user: zero',
      'user: one',
      'calls lookup',
      '=> found',
      'user: two',
    ]);
    expect(await world.statuses()).toEqual({
      ...BOTH_ANSWERED,
      'm-0': 'answered',
    });
  });

  it('counts a steer that a failed turn had applied as answered', async () => {
    const world = new World(isGuarded, [
      [
        call('nudge'),
      ],
      [
        call('lookup'),
      ],
      'fails',
      answer('done'),
      answer('more'),
    ]);
    await world.cut(async () => (await world.record()).turn?.stopped !== undefined);
    await world.interruptResuming();
    expect(world.asked()).toEqual([
      'user: one',
      'calls nudge',
      '=> nudged',
      'user: s-1',
      'calls lookup',
      '=> found',
      'user: two',
    ]);
    expect(await world.statuses()).toEqual({
      ...BOTH_ANSWERED,
      's-1': 'answered',
    });
  });

  it.each([
    {
      keptSteers: 'apply',
      last: [
        'user: two',
        'user: s-2',
      ],
      status: 'answered',
    },
    {
      keptSteers: 'drop',
      last: [
        'user: two',
      ],
      status: 'dropped',
    },
  ] as const)('has a steer that the turn had applied once, and does with another as told: $keptSteers', async ({
    keptSteers,
    last,
    status,
  }) => {
    const world = new World(isGuarded, [
      [
        call('nudge'),
      ],
      [
        call('lookup'),
      ],
      'hangs',
      answer('done'),
      answer('more'),
    ]);
    await world.cut(() => world.server.rounds.length === 3, {
      steer: 's-2',
    });
    await world.interruptResuming({
      keptSteers,
    });
    expect(world.asked()).toEqual([
      'user: one',
      'calls nudge',
      '=> nudged',
      'user: s-1',
      'calls lookup',
      '=> found',
      ...last,
    ]);
    expect(await world.statuses()).toEqual({
      ...BOTH_ANSWERED,
      's-1': 'answered',
      's-2': status,
    });
  });
});
