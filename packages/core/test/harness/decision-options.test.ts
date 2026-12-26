/**
 * The options that come with a decision say how the turn goes on until it next comes to rest by
 * itself after a run took the decision up, whichever host runs it, and not after that (spec 23
 * § Which options a turn runs with).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type {
  ContextData,
  DecisionItem,
  ExecuteOptions,
  StorageAdapter,
  Tool,
} from '@noetic-tools/types';
import { z } from 'zod';
import { inParallel } from '../../src/builders/control-flow-builders';
import { callModel } from '../../src/builders/step-builders';
import { hold, tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { startFakeOpenRouter } from '../_helpers';
import { allow, durable, THREAD, within } from './_two-holds';

//#region Fixtures

const servers: {
  stop(): void;
}[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop();
  }
});

function named(
  name: string,
  needsApproval = false,
  run: () => Promise<string | undefined> = async () => undefined,
): Tool {
  return tool({
    name,
    description: name,
    input: z.object({}),
    output: z.string(),
    needsApproval,
    execute: async () => (await run()) ?? name,
  });
}

/** What `who` sends with a message or decision: one tool, named after them. */
const from = (who: string): ExecuteOptions => ({
  ...THREAD,
  resourceId: who,
  tools: [
    named(`${who}_tool`),
  ],
});

const ask = (harness: AgentHarness): Promise<void> =>
  harness.execute('ask', {
    ...from('alice'),
    messageId: 'ask',
  });

const settled = (harness: AgentHarness): Promise<void> =>
  within(harness.waitForIdle(), 'the thread', 8e3);

async function until(isTrue: () => Promise<boolean> | boolean): Promise<void> {
  for (let i = 0; i < 1e3 && !(await isTrue()); i += 1) {
    await Bun.sleep(5);
  }
  assert(await isTrue());
}

const holdsCall = (harness: AgentHarness, name: string) => async (): Promise<boolean> =>
  (await harness.pending(THREAD)).some(({ callId }) => callId === `call_${name}`);

const RecordSchema = z.looseObject({
  turn: z.looseObject({}).optional(),
});

/** Changes the turn on record, as another host would leave it. */
async function mark(storage: StorageAdapter, change: Record<string, unknown>): Promise<void> {
  const record = RecordSchema.parse(await storage.get('session:t'));
  const { parked: _parked, answerReady: _ready, ...turn } = record.turn ?? {};
  await storage.set('session:t', {
    ...record,
    turn: {
      ...turn,
      ...change,
    },
  });
}

/** Keeps a steer for the turn, as a host that ran it did before it died. */
async function keepSteer(storage: StorageAdapter, text: string): Promise<void> {
  await storage.set('session:t', {
    ...RecordSchema.parse(await storage.get('session:t')),
    steers: [
      {
        id: text,
        input: text,
        deliveryMode: 'between-rounds',
        enqueuedAt: 1,
      },
    ],
  });
}

/** Marks the turn as one that the flow of its host does not fit. */
const STUCK = {
  stuck: {
    path: 'x',
    from: 'v1',
    to: 'v2',
  },
};

/** Storage as a process sees it that can stop, and never hears from it again. */
function mortal(storage: StorageAdapter): {
  adapter: StorageAdapter;
  die(): void;
} {
  let isDead = false;
  const whileAlive = <T>(run: () => Promise<T>): Promise<T> =>
    isDead ? new Promise<never>(() => {}) : run();
  return {
    adapter: {
      get: (key) => whileAlive(() => storage.get(key)),
      set: (key, value) => whileAlive(() => storage.set(key, value)),
      delete: (key) => whileAlive(() => storage.delete(key)),
      list: (prefix) => whileAlive(() => storage.list(prefix)),
      swap: (key, prev, next) =>
        whileAlive(async () => (await storage.swap?.(key, prev, next)) ?? false),
    },
    die: () => {
      isDead = true;
    },
  };
}

/** Storage as a host sees it that cannot take a turn's lease while `isCutOff`: it resumes none. */
const leaseless = (
  storage: StorageAdapter,
  isCutOff: () => boolean = () => true,
): StorageAdapter => ({
  ...storage,
  swap: async (key, prev, next) =>
    key === 'turn-lease:t' && isCutOff()
      ? false
      : ((await storage.swap?.(key, prev, next)) ?? false),
});

/** Storage as a host sees it that gets to the thread's record only on `goOn`, once it stored an answer. */
function slowToNote(storage: StorageAdapter): {
  slow: StorageAdapter;
  /** It has stored the answer, and waits for the record. */
  waits: Promise<void>;
  goOn(): void;
} {
  const gate = Promise.withResolvers<void>();
  const waits = Promise.withResolvers<void>();
  let isAnswered = false;
  return {
    slow: {
      ...storage,
      get: async (key) => {
        if (isAnswered && key === 'session:t') {
          waits.resolve();
          await gate.promise;
        }
        return storage.get(key);
      },
      swap: async (key, prev, next) => {
        const isStored = (await storage.swap?.(key, prev, next)) ?? false;
        isAnswered ||= key.includes(':held:') && JSON.stringify(next).includes('"resolution"');
        return isStored;
      },
    },
    waits: waits.promise,
    goOn: () => gate.resolve(),
  };
}

/** The lease of a host that died runs out. */
const freeLease = (storage: StorageAdapter): Promise<void> => storage.delete('turn-lease:t');

/**
 * Hosts on one storage. The model asks for a call `a`, then for `b`, each of which needs
 * approval, and answers then. `offered` has whose tools it was offered each time, and
 * `requests` what it was asked.
 */
function thread(calls: ReadonlyArray<'a' | 'b'>) {
  const storage = durable();
  const offered: string[] = [];
  const requests: string[] = [];
  const model = {
    /** How many of the next requests fail. */
    refusals: 0,
    /** As it is asked. */
    onAsked: (): void => {},
  };
  /** What the tools that need approval do. */
  const tools = {
    onRun: async (): Promise<string | undefined> => undefined,
  };
  const server = startFakeOpenRouter((input) => {
    const text = JSON.stringify(input);
    requests.push(text);
    const names = server.rounds.at(-1)?.tools ?? [];
    offered.push(names.filter((name) => name.endsWith('_tool')).join());
    model.onAsked();
    const next = calls.find((name) => !text.includes(`"call_${name}"`));
    return next
      ? [
          {
            type: 'function_call',
            id: `fc_${next}`,
            call_id: `call_${next}`,
            name: next,
            arguments: '{}',
            status: 'completed',
          },
        ]
      : [
          {
            type: 'message',
            id: 'msg_done',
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
  });
  const proxy = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (request) =>
      model.refusals-- > 0
        ? Response.json(
            {
              error: {
                message: 'bad',
                code: 400,
              },
            },
            {
              status: 400,
            },
          )
        : fetch(`${server.baseUrl}/responses`, {
            method: request.method,
            headers: {
              'content-type': 'application/json',
            },
            body: await request.text(),
          }),
  });
  servers.push(server, {
    stop: () => void proxy.stop(true),
  });
  const agent = callModel<ContextData, string, string>({
    id: 'agent',
    model: 'test/model',
    // With a list, even an empty one, the model could use none of those a message brings.
    ...(calls.length > 0 && {
      tools: calls.map((name) => named(name, true, () => tools.onRun())),
    }),
  });
  const open = ({
    graceMs,
    waitMs = 5e3,
    adapter = storage,
    hasHook = true,
    inPath = false,
    autoWake = false,
    steerWhileHeld,
  }: {
    graceMs: number;
    waitMs?: number;
    adapter?: StorageAdapter;
    hasHook?: boolean;
    /** The agent is the one path of an open graph. */
    inPath?: boolean;
    autoWake?: boolean;
    steerWhileHeld?: 'apply' | 'defer';
  }): AgentHarness =>
    new AgentHarness({
      name: 'heard',
      steerWhileHeld,
      params: {},
      agentGraph: inPath
        ? inParallel<ContextData, string, string>({
            id: 'graph',
            mode: 'settle',
            onFailure: 'hold',
            paths: [
              agent,
            ],
            merge: () => 'merged',
          })
        : agent,
      callModelDefaults: {
        provider: 'openrouter',
        apiKey: 'sk-test',
        baseUrl: `http://127.0.0.1:${proxy.port}`,
      },
      turnOptions: hasHook ? () => from('host') : undefined,
      environment: {
        storage: {
          adapter,
          lease: {
            ttlMs: 3e3,
            waitMs,
          },
          park: {
            graceMs,
            autoWake,
          },
        },
      },
    });
  return {
    storage,
    model,
    tools,
    offered,
    requests,
    open,
  };
}

type Thread = ReturnType<typeof thread>;

//#endregion

describe('a decision whose turn came to rest after it', () => {
  for (const [how, bringBack, who] of [
    [
      'the message that started it',
      ask,
      'alice',
    ],
    [
      'a wake',
      (harness: AgentHarness) => harness.wake(THREAD),
      'host',
    ],
    [
      'a wake with options',
      (harness: AgentHarness) =>
        harness.wake({
          ...THREAD,
          options: from('fresh'),
        }),
      'fresh',
    ],
  ] as const) {
    it(`says nothing of a turn that failed after that, brought back by ${how}`, async () => {
      const { model, offered, open } = thread([
        'a',
      ]);
      const harness = open({
        graceMs: 5e3,
      });
      await ask(harness);
      const response = harness.getAgentResponse(THREAD).then(
        () => 'answered',
        () => 'failed',
      );
      await until(holdsCall(harness, 'a'));
      model.refusals = 1;
      await harness.execute(allow('a'), from('bob'));
      expect(await response).toBe('failed');
      await settled(harness);
      await bringBack(harness);
      await settled(harness);
      expect(offered).toEqual([
        'alice_tool',
        `${who}_tool`,
      ]);
    });
  }

  it('says nothing on the host that took it when another did it', async () => {
    const { storage, offered, open } = thread([
      'a',
      'b',
    ]);
    const running = open({
      graceMs: 700,
    });
    const deciding = open({
      graceMs: 0,
      waitMs: 100,
    });
    await ask(running);
    await until(holdsCall(running, 'a'));
    await deciding.execute(allow('a'), from('bob')).catch(() => undefined);
    await until(holdsCall(running, 'b'));
    await settled(running);
    await settled(deciding);
    const before = offered.length;
    expect(offered).not.toContain('bob_tool');
    // Someone else approves the second call, on a host that dies before it resumes the turn.
    const dying = open({
      graceMs: 0,
      hasHook: false,
      adapter: {
        ...storage,
        swap: async (key, prev, next) =>
          key === 'turn-lease:t'
            ? await new Promise<never>(() => {})
            : ((await storage.swap?.(key, prev, next)) ?? false),
      },
    });
    void dying.execute(allow('b'), THREAD);
    await until(async () => !(await holdsCall(running, 'b')()));
    await deciding.wake({
      ...THREAD,
      options: from('fresh'),
    });
    await settled(deciding);
    expect(offered.slice(before)).toEqual([
      'fresh_tool',
    ]);
  });

  it('says nothing when its wake waited for the host that did it', async () => {
    const { model, offered, open } = thread([
      'a',
    ]);
    const running = open({
      graceMs: 5e3,
    });
    const deciding = open({
      graceMs: 0,
    });
    await ask(running);
    const response = running.getAgentResponse(THREAD).then(
      () => 'answered',
      () => 'failed',
    );
    await until(holdsCall(running, 'a'));
    model.refusals = 1;
    await deciding.execute(allow('a'), from('bob'));
    expect(await response).toBe('failed');
    await settled(running);
    await settled(deciding);
    expect(offered).toEqual([
      'alice_tool',
      'host_tool',
    ]);
  });

  it('says nothing of a turn that another host took up once it was settled', async () => {
    const { storage, offered, open } = thread([
      'a',
    ]);
    const first = open({
      graceMs: 0,
    });
    await ask(first);
    await settled(first);
    await first.close();
    await mark(storage, STUCK);
    let isCutOff = true;
    const deciding = open({
      graceMs: 0,
      waitMs: 50,
      adapter: leaseless(storage, () => isCutOff),
    });
    const goOn: DecisionItem = {
      type: 'noetic:decision',
      action: 'continue',
    };
    await deciding
      .execute(
        [
          goOn,
        ],
        from('bob'),
      )
      .catch(() => undefined);
    await settled(deciding);
    const other = open({
      graceMs: 0,
    });
    await other.wake(THREAD);
    await settled(other);
    expect(await holdsCall(other, 'a')()).toBe(true);
    await other.close();
    await mark(storage, {
      answerReady: true,
    });
    isCutOff = false;
    for (const key of await storage.list('execution:')) {
      if (key.includes(':held:')) {
        await storage.set(key, {
          ...z.looseObject({}).parse(await storage.get(key)),
          resolution: {
            action: 'allow',
          },
        });
      }
    }
    await deciding.wake(THREAD);
    await settled(deciding);
    expect(offered).toEqual([
      'alice_tool',
      'host_tool',
    ]);
  });
});

describe('a decision on a call in a path that failed after it', () => {
  it('says nothing of how the path runs again', async () => {
    const { model, offered, open } = thread([
      'a',
    ]);
    const harness = open({
      graceMs: 300,
      inPath: true,
    });
    await ask(harness);
    await until(async () => (await harness.pending(THREAD)).length === 1);
    const [held] = await harness.pending(THREAD);
    assert(held);
    model.refusals = 1;
    await harness.execute(
      {
        type: 'noetic:decision',
        callId: held.callId,
        action: 'allow',
      },
      from('bob'),
    );
    await until(async () =>
      (await harness.pending(THREAD)).some(({ reason }) => reason === 'path'),
    );
    await settled(harness);
    const [failed] = await harness.pending(THREAD);
    assert(failed);
    await harness.execute(
      {
        type: 'noetic:decision',
        callId: failed.callId,
        action: 'allow',
      },
      THREAD,
    );
    await settled(harness);
    expect(offered).toEqual([
      'alice_tool',
      'alice_tool',
    ]);
  });
});

describe('an answer', () => {
  it('sent again once the turn has rested after it does not bring the turn back', async () => {
    const { storage, offered, open } = thread([
      'a',
    ]);
    const harness = open({
      graceMs: 0,
    });
    await ask(harness);
    await settled(harness);
    // A run took the answer up and came to rest before it got to the call, whose path is held.
    const [key] = (await storage.list('execution:')).filter((each) => each.includes(':held:'));
    assert(key);
    await storage.set(key, {
      ...z.looseObject({}).parse(await storage.get(key)),
      resolution: {
        action: 'allow',
      },
      answerId: 'answered',
      taken: true,
    });
    const lease = await storage.get('turn-lease:t');
    await harness.execute(allow('a'), from('bob'));
    await settled(harness);
    expect(await storage.get('turn-lease:t')).toEqual(lease);
    expect(offered).toEqual([
      'alice_tool',
    ]);
  });

  it('sent again while the turn runs does not have every held call read', async () => {
    const { storage, tools, open } = thread([
      'a',
    ]);
    const others: string[] = [];
    const harness = open({
      graceMs: 0,
      adapter: {
        ...storage,
        get: async (key) => {
          if (key.includes(':held:other_')) {
            others.push(key);
          }
          return storage.get(key);
        },
      },
    });
    await ask(harness);
    await settled(harness);
    const running = Promise.withResolvers<void>();
    const goOn = Promise.withResolvers<undefined>();
    tools.onRun = () => {
      running.resolve();
      return goOn.promise;
    };
    await harness.execute(allow('a'), from('bob'));
    await within(running.promise, 'the call to run');
    const [key] = (await storage.list('execution:')).filter((each) => each.includes(':held:'));
    assert(key);
    for (const callId of [
      'other_1',
      'other_2',
      'other_3',
    ]) {
      const {
        resolution: _resolution,
        answerId: _id,
        ...held
      } = z.looseObject({}).parse(await storage.get(key));
      await storage.set(key.replace('call_a', callId), {
        ...held,
        callId,
      });
    }
    others.length = 0;
    await harness.execute(allow('a'), from('bob'));
    expect(others).toEqual([]);
    goOn.resolve(undefined);
    await settled(harness);
  });

  for (const durableWake of [
    false,
    true,
  ]) {
    it(`of an onHeld handler goes on the record of a turn at rest (durableWake: ${durableWake})`, async () => {
      const { storage, open } = thread([
        'a',
      ]);
      let isCutOff = false;
      const harness = open({
        graceMs: 0,
        waitMs: 50,
        adapter: leaseless(storage, () => isCutOff),
      });
      await ask(harness);
      await settled(harness);
      const [held] = await harness.pending(THREAD);
      const { turn } = z
        .object({
          turn: z.object({
            executionId: z.string(),
          }),
        })
        .parse(await storage.get('session:t'));
      assert(held);
      // A durable reply answers a call that only its resolver may.
      const [key] = (await storage.list('execution:')).filter((each) => each.includes(':held:'));
      assert(key);
      await storage.set(key, {
        ...z.looseObject({}).parse(await storage.get(key)),
        ...(durableWake && {
          private: true,
        }),
      });
      isCutOff = true;
      await harness
        .answerHeld({
          threadId: 't',
          executionId: turn.executionId,
          callId: held.callId,
          argsHash: held.argsHash,
          durableWake,
          resolution: {
            action: 'allow',
          },
        })
        .catch(() => undefined);
      await settled(harness);
      expect(RecordSchema.parse(await storage.get('session:t')).turn?.decided).toHaveLength(1);
    });
  }
});

describe('a decision whose turn has yet to come to rest', () => {
  it('counts on the host it is sent to again, when the first died as the call ran', async () => {
    const { storage, tools, offered, open } = thread([
      'a',
    ]);
    const { adapter, die } = mortal(storage);
    const first = open({
      graceMs: 0,
      adapter,
    });
    await ask(first);
    await settled(first);
    const died = Promise.withResolvers<void>();
    tools.onRun = () => {
      tools.onRun = async () => undefined;
      die();
      died.resolve();
      return new Promise<never>(() => {});
    };
    void first.execute(allow('a'), from('bob')).catch(() => undefined);
    await died.promise;
    await freeLease(storage);
    const next = open({
      graceMs: 0,
    });
    await next.execute(allow('a'), from('bob'));
    await settled(next);
    expect(offered).toEqual([
      'alice_tool',
      'bob_tool',
    ]);
  });

  /** The call `a` never comes back: its host dies as it runs. Resolves once it has. */
  function diesInCall(tools: Thread['tools'], die: () => void): Promise<void> {
    return new Promise((resolve) => {
      tools.onRun = () => {
        tools.onRun = async () => undefined;
        die();
        resolve();
        return new Promise<never>(() => {});
      };
    });
  }

  it('counts with the options it only has when it is sent again', async () => {
    const { storage, tools, offered, open } = thread([
      'a',
    ]);
    const { adapter, die } = mortal(storage);
    const first = open({
      graceMs: 0,
      adapter,
    });
    await ask(first);
    await settled(first);
    const died = diesInCall(tools, die);
    void first.execute(allow('a'), THREAD).catch(() => undefined);
    await died;
    await freeLease(storage);
    const next = open({
      graceMs: 0,
    });
    await next.execute(allow('a'), from('bob'));
    await settled(next);
    expect(offered).toEqual([
      'alice_tool',
      'bob_tool',
    ]);
  });

  it.each([
    [
      'began with it',
      0,
    ],
    [
      'heard it as it ran',
      5e3,
    ],
  ])('counts when its first host died before it was on record, and one that %s did too', async (_, graceMs) => {
    const { storage, tools, offered, open } = thread([
      'a',
    ]);
    const running = mortal(storage);
    const runner = open({
      graceMs,
      adapter: running.adapter,
    });
    await ask(runner);
    await until(holdsCall(runner, 'a'));
    if (graceMs === 0) {
      await settled(runner);
    }
    const diedToo = diesInCall(tools, running.die);
    const deciding = mortal(storage);
    const stored = Promise.withResolvers<void>();
    void open({
      graceMs: 0,
      adapter: {
        ...deciding.adapter,
        swap: async (key, prev, next) => {
          const isStored = await storage.swap?.(key, prev, next);
          if (key.includes(':held:')) {
            deciding.die();
            stored.resolve();
          }
          return deciding.adapter.get('').then(() => isStored ?? false);
        },
      },
    })
      .execute(allow('a'), from('bob'))
      .catch(() => undefined);
    await stored.promise;
    if (graceMs === 0) {
      void runner.wake(THREAD).catch(() => undefined);
    }
    await diedToo;
    await freeLease(storage);
    const next = open({
      graceMs: 0,
    });
    await next.execute(allow('a'), from('bob'));
    await settled(next);
    expect(offered).toEqual([
      'alice_tool',
      'bob_tool',
    ]);
  });

  it('counts when its slow host gets to the record after a run did all of it, and died', async () => {
    const { storage, model, offered, open } = thread([
      'a',
    ]);
    const { adapter, die } = mortal(storage);
    const runner = open({
      graceMs: 5e3,
      adapter,
    });
    await ask(runner);
    await until(holdsCall(runner, 'a'));
    const { slow, waits, goOn } = slowToNote(storage);
    const deciding = open({
      graceMs: 0,
      adapter: slow,
    });
    const asked = new Promise<void>((resolve) => {
      model.onAsked = () => {
        model.onAsked = () => {};
        die();
        resolve();
      };
    });
    const approving = deciding.execute(allow('a'), from('bob')).catch(() => undefined);
    await waits;
    await asked;
    goOn();
    await freeLease(storage);
    await approving;
    await deciding.wake(THREAD);
    await settled(deciding);
    expect(offered).toEqual([
      'alice_tool',
      'alice_tool',
      'bob_tool',
    ]);
  });

  it('is one of a run already going on when the turn was opening as it landed', async () => {
    const { storage, offered, open } = thread([
      'a',
      'b',
    ]);
    let deciding: Promise<unknown> | undefined;
    let isOpening = false;
    const harness: AgentHarness = open({
      graceMs: 0,
      adapter: {
        ...storage,
        swap: async (key, prev, next) => {
          const { turn } = RecordSchema.safeParse(next).data ?? {};
          if (isOpening && key === 'session:t' && turn && !turn.parked && !turn.answerReady) {
            // The turn has its options by now, and is about to begin.
            isOpening = false;
            deciding = harness.execute(allow('a'), from('bob'));
            await until(async () => !(await holdsCall(harness, 'a')()));
          }
          return (await storage.swap?.(key, prev, next)) ?? false;
        },
      },
    });
    await ask(harness);
    await settled(harness);
    isOpening = true;
    await harness.execute('hey', {
      ...from('carol'),
      deliveryMode: 'between-rounds',
    });
    await until(() => deciding !== undefined);
    assert(deciding);
    await deciding;
    await until(holdsCall(harness, 'b'));
    await settled(harness);
    await harness.execute(allow('b'), THREAD);
    await settled(harness);
    expect(offered).toEqual([
      'alice_tool',
      'alice_tool',
      'alice_tool',
    ]);
  });

  it('counts when it lands once its host has the lease, before the turn has its options', async () => {
    const { storage, offered, open } = thread([
      'a',
    ]);
    let deciding: Promise<unknown> | undefined;
    let isWaking = false;
    const harness: AgentHarness = open({
      graceMs: 0,
      adapter: {
        ...storage,
        swap: async (key, prev, next) => {
          const isDone = (await storage.swap?.(key, prev, next)) ?? false;
          if (isWaking && isDone && key === 'turn-lease:t') {
            isWaking = false;
            deciding = harness.execute(allow('a'), from('bob'));
            await until(
              async () =>
                RecordSchema.parse(await storage.get('session:t')).turn?.decided !== undefined,
            );
          }
          return isDone;
        },
      },
    });
    await ask(harness);
    await settled(harness);
    isWaking = true;
    await harness.wake({
      ...THREAD,
      options: from('carol'),
    });
    await until(() => deciding !== undefined);
    await deciding;
    await settled(harness);
    expect(offered).toEqual([
      'alice_tool',
      'bob_tool',
    ]);
  });

  it('counts when storage said nothing of the write that took it up', async () => {
    const { storage, offered, open } = thread([
      'a',
    ]);
    let isArmed = false;
    const harness = open({
      graceMs: 0,
      adapter: {
        ...storage,
        swap: async (key, prev, next) => {
          const isSwapped = (await storage.swap?.(key, prev, next)) ?? false;
          if (isArmed && key.includes(':held:') && JSON.stringify(next).includes('"taken":true')) {
            isArmed = false;
            throw new Error('the reply was lost');
          }
          return isSwapped;
        },
      },
    });
    await ask(harness);
    await settled(harness);
    isArmed = true;
    await harness.execute(allow('a'), from('bob')).catch(() => undefined);
    await settled(harness);
    expect(isArmed).toBe(false);
    await harness.wake(THREAD);
    await settled(harness);
    expect(offered).toEqual([
      'alice_tool',
      'bob_tool',
    ]);
  });

  it('counts when storage failed as the call ran', async () => {
    const { storage, tools, offered, open } = thread([
      'a',
    ]);
    let isDown = false;
    const whileUp = async <T>(run: () => Promise<T>): Promise<T> => {
      if (isDown) {
        throw new Error('down');
      }
      return run();
    };
    const harness = open({
      graceMs: 0,
      adapter: {
        ...storage,
        set: (key, value) => whileUp(() => storage.set(key, value)),
        swap: (key, prev, next) =>
          whileUp(async () => (await storage.swap?.(key, prev, next)) ?? false),
      },
    });
    await ask(harness);
    await settled(harness);
    tools.onRun = async () => {
      tools.onRun = async () => undefined;
      isDown = true;
      return undefined;
    };
    await harness.execute(allow('a'), from('bob')).catch(() => undefined);
    await settled(harness);
    expect(isDown).toBe(true);
    isDown = false;
    await freeLease(storage);
    await harness.wake(THREAD);
    await settled(harness);
    expect(offered).toEqual([
      'alice_tool',
      'bob_tool',
    ]);
  });

  it('counts when a stuck turn was settled, and storage failed as it began', async () => {
    const { storage, offered, open } = thread([
      'a',
    ]);
    let isArmed = false;
    const harness = open({
      graceMs: 0,
      adapter: {
        ...storage,
        list: async (prefix) => {
          const { turn } = isArmed ? RecordSchema.parse(await storage.get('session:t')) : {};
          // The turn has begun.
          if (turn && !turn.stuck && !turn.answerReady && prefix.includes(':path:')) {
            isArmed = false;
            throw new Error('down');
          }
          return storage.list(prefix);
        },
      },
    });
    await ask(harness);
    await settled(harness);
    await mark(storage, STUCK);
    isArmed = true;
    await harness
      .execute(
        {
          type: 'noetic:decision',
          action: 'restart',
        },
        from('bob'),
      )
      .catch(() => undefined);
    await settled(harness);
    expect(isArmed).toBe(false);
    await harness.wake(THREAD);
    await settled(harness);
    expect(offered).toEqual([
      'alice_tool',
      'bob_tool',
    ]);
  });

  it('counts when it gives an output to a path that ran as its host died', async () => {
    const { storage, model, offered, open } = thread([]);
    const { adapter, die } = mortal(storage);
    const first = open({
      graceMs: 0,
      adapter,
      inPath: true,
    });
    model.onAsked = die;
    void ask(first).catch(() => undefined);
    await until(() => offered.length === 1);
    await freeLease(storage);
    const next = open({
      graceMs: 0,
      inPath: true,
    });
    await next.execute(
      {
        type: 'noetic:decision',
        callId: 'agent',
        output: 'given',
      },
      from('bob'),
    );
    await settled(next);
    expect(offered).toEqual([
      'alice_tool',
      'bob_tool',
    ]);
  });

  it('goes before the options of a wake', async () => {
    const { storage, offered, open } = thread([
      'a',
    ]);
    const first = open({
      graceMs: 0,
    });
    await ask(first);
    await settled(first);
    let isCutOff = true;
    const deciding = open({
      graceMs: 0,
      waitMs: 50,
      adapter: leaseless(storage, () => isCutOff),
    });
    await deciding.execute(allow('a'), from('bob')).catch(() => undefined);
    await settled(deciding);
    isCutOff = false;
    await deciding.wake({
      ...THREAD,
      options: from('fresh'),
    });
    await settled(deciding);
    expect(offered).toEqual([
      'alice_tool',
      'bob_tool',
    ]);
  });
});

/** A turn of Alice's that Bob had go on past `a`, with his tools. It waits on `b` now. */
async function pastBob(opts: Partial<Parameters<ReturnType<typeof thread>['open']>[0]> = {}) {
  const world = thread([
    'a',
    'b',
  ]);
  const harness = world.open({
    graceMs: 0,
    ...opts,
  });
  await ask(harness);
  await settled(harness);
  await harness.execute(allow('a'), from('bob'));
  await until(holdsCall(harness, 'b'));
  await settled(harness);
  expect(world.offered.splice(0)).toEqual([
    'alice_tool',
    'bob_tool',
  ]);
  return {
    ...world,
    harness,
  };
}

const steer = (harness: AgentHarness, options: ExecuteOptions): Promise<void> =>
  harness.execute('and this', {
    deliveryMode: 'between-rounds',
    messageId: 'steer',
    ...options,
  });

describe('a turn that parked again after a decision', () => {
  it('goes on with its own options when someone else decides without any', async () => {
    const { offered, harness } = await pastBob();
    await harness.execute(allow('b'), THREAD);
    await settled(harness);
    expect(offered).toEqual([
      'alice_tool',
    ]);
  });

  it('goes on with its own options when someone else steers it', async () => {
    const { offered, requests, harness } = await pastBob();
    // It is applied at once, and the held call skipped.
    await steer(harness, from('carol'));
    await until(() => offered.length > 0);
    await settled(harness);
    expect(requests.at(-1)).toContain('and this');
    expect(new Set(offered)).toEqual(
      new Set([
        'alice_tool',
      ]),
    );
  });

  it('goes on with those of a wake', async () => {
    const { offered, tools, harness } = await pastBob({
      autoWake: false,
    });
    tools.onRun = async () =>
      hold({
        dueAt: Date.now() + 50,
        onDue: 'deny',
      });
    await harness.execute(allow('b'), from('dave'));
    await settled(harness);
    await Bun.sleep(60);
    await harness.wake({
      ...THREAD,
      options: from('fresh'),
    });
    await settled(harness);
    expect(offered).toEqual([
      'fresh_tool',
    ]);
  });

  it('is woken by its harness with its own options', async () => {
    const { offered, tools, harness } = await pastBob({
      autoWake: true,
    });
    tools.onRun = async () =>
      hold({
        dueAt: Date.now() + 50,
        onDue: 'deny',
      });
    await harness.execute(allow('b'), from('dave'));
    await until(() => offered.length > 0);
    await settled(harness);
    expect(offered).toEqual([
      'alice_tool',
    ]);
  });

  it('has those of its host where nobody knows its own', async () => {
    const world = thread([
      'a',
      'b',
    ]);
    const first = world.open({
      graceMs: 0,
    });
    await ask(first);
    await settled(first);
    await first.close();
    const next = world.open({
      graceMs: 0,
    });
    await next.execute(allow('a'), from('bob'));
    await until(holdsCall(next, 'b'));
    await settled(next);
    await next.execute(allow('b'), THREAD);
    await settled(next);
    expect(world.offered).toEqual([
      'alice_tool',
      'bob_tool',
      'host_tool',
    ]);
  });

  it('has them too when storage cannot compare-and-set, and it failed after the decision', async () => {
    const { model, offered, open } = thread([
      'a',
    ]);
    const harness = open({
      graceMs: 0,
      adapter: createInMemoryStorage(),
    });
    await ask(harness);
    const response = harness.getAgentResponse(THREAD).catch(() => undefined);
    await until(holdsCall(harness, 'a'));
    model.refusals = 1;
    await harness.execute(allow('a'), from('bob'));
    expect(await response).toBeUndefined();
    await settled(harness);
    await ask(harness);
    await settled(harness);
    expect(offered).toEqual([
      'alice_tool',
      'alice_tool',
    ]);
  });
});

describe('two decisions about a turn', () => {
  it('each count until the turn rests after a run took that one up', async () => {
    const { storage, offered, open } = thread([
      'a',
      'b',
    ]);
    const running = open({
      graceMs: 0,
    });
    await ask(running);
    await settled(running);
    let isCutOff = true;
    const deciding = open({
      graceMs: 0,
      waitMs: 50,
      adapter: leaseless(storage, () => isCutOff),
    });
    // Another host takes the first one up, and parks. The second one is still to be heard.
    await deciding.execute(allow('a'), from('bob')).catch(() => undefined);
    await settled(deciding);
    await running.wake(THREAD);
    await until(holdsCall(running, 'b'));
    await settled(running);
    await running.close();
    await deciding.execute(allow('b'), from('carol')).catch(() => undefined);
    await settled(deciding);
    isCutOff = false;
    await deciding.wake(THREAD);
    await settled(deciding);
    expect(offered).toEqual([
      'alice_tool',
      'host_tool',
      'carol_tool',
    ]);
  });

  it('of which a restart is the last leave none of the first', async () => {
    const { storage, offered, open } = thread([
      'a',
    ]);
    let isCutOff = false;
    const harness = open({
      graceMs: 0,
      waitMs: 50,
      adapter: leaseless(storage, () => isCutOff),
    });
    await ask(harness);
    await settled(harness);
    // The approval is stored, and the turn turns out not to fit the flow as it goes on.
    isCutOff = true;
    await harness.execute(allow('a'), from('bob')).catch(() => undefined);
    await settled(harness);
    await mark(storage, STUCK);
    isCutOff = false;
    await harness.execute(
      {
        type: 'noetic:decision',
        action: 'restart',
      },
      THREAD,
    );
    await settled(harness);
    expect(offered).toEqual([
      'alice_tool',
      'alice_tool',
    ]);
  });
});

describe('a decision that a restart gave up', () => {
  it('stays so when its host only gets to the record once the restarted turn runs', async () => {
    const { storage, model, offered, open } = thread([
      'a',
    ]);
    const { slow, waits, goOn } = slowToNote(storage);
    const deciding = open({
      graceMs: 0,
      adapter: slow,
    });
    await ask(deciding);
    await settled(deciding);
    const approving = deciding.execute(allow('a'), from('bob')).catch(() => undefined);
    await waits;
    await mark(storage, STUCK);
    const { adapter, die } = mortal(storage);
    const asked = new Promise<void>((resolve) => {
      model.onAsked = () => {
        model.onAsked = () => {};
        die();
        resolve();
      };
    });
    void open({
      graceMs: 0,
      adapter,
    })
      .execute(
        {
          type: 'noetic:decision',
          action: 'restart',
        },
        THREAD,
      )
      .catch(() => undefined);
    await asked;
    goOn();
    await freeLease(storage);
    await approving;
    await settled(deciding);
    await deciding.wake(THREAD);
    await settled(deciding);
    expect(offered.length).toBeGreaterThan(2);
    expect(offered).not.toContain('bob_tool');
  });

  it.each([
    'swap',
    'swapGuarded',
  ] as const)('stays so when the restart lands as its host opens the turn, on %s', async (kind) => {
    const { storage, offered, requests, open } = thread([
      'a',
    ]);
    const shared: StorageAdapter = {
      ...storage,
      swapGuarded: kind === 'swapGuarded' ? storage.swapGuarded : undefined,
    };
    const elsewhere = open({
      graceMs: 0,
      waitMs: 50,
      adapter: leaseless(shared),
    });
    let isCutOff = false;
    let isOpening = false;
    let restart: Promise<void> | undefined;
    const reached = leaseless(shared, () => isCutOff);
    const deciding = open({
      graceMs: 0,
      waitMs: 50,
      adapter: {
        ...reached,
        list: async (prefix) => {
          // It has read which decisions count, and looks up which of them no run took up.
          if (isOpening && !restart && prefix.endsWith(':held:')) {
            restart = elsewhere
              .execute(
                {
                  type: 'noetic:decision',
                  action: 'restart',
                },
                THREAD,
              )
              .catch(() => undefined);
            await until(
              async () =>
                RecordSchema.parse(await storage.get('session:t')).turn?.stuck === undefined,
            );
          }
          return shared.list(prefix);
        },
      },
    });
    await ask(deciding);
    await settled(deciding);
    isCutOff = true;
    await deciding
      .execute(allow('a'), {
        ...from('bob'),
        keptSteers: 'drop',
      })
      .catch(() => undefined);
    await settled(deciding);
    await mark(storage, STUCK);
    await keepSteer(storage, 'and this');
    isCutOff = false;
    isOpening = true;
    await ask(deciding).catch(() => undefined);
    await settled(deciding);
    assert(restart);
    await restart;
    await settled(deciding);
    expect(offered).toEqual([
      'alice_tool',
      'alice_tool',
    ]);
    // Nor did it drop the steers that the thread kept.
    const { steers } = RecordSchema.parse(await storage.get('session:t'));
    expect(JSON.stringify(steers ?? []) + requests.at(-1)).toContain('and this');
  });
});

describe('a turn that is abandoned as its host opens it', () => {
  for (const kind of [
    'swap',
    'swapGuarded',
  ] as const) {
    it.each([
      'is restored',
      'begins',
    ] as const)(`takes what was decided about it along, on ${kind}, before it %s`, async (when) => {
      const { storage, offered, requests, open } = thread([
        'a',
      ]);
      const shared: StorageAdapter = {
        ...storage,
        swapGuarded: kind === 'swapGuarded' ? storage.swapGuarded : undefined,
      };
      const elsewhere = open({
        graceMs: 0,
        waitMs: 50,
        adapter: leaseless(shared),
      });
      let isCutOff = false;
      let isOpening = false;
      let abandon: Promise<void> | undefined;
      const abandonOnce = async (): Promise<void> => {
        if (!isOpening || abandon) {
          return;
        }
        abandon = elsewhere.execute(
          {
            type: 'noetic:decision',
            action: 'abandon',
          },
          THREAD,
        );
        await abandon;
      };
      const reached = leaseless(shared, () => isCutOff);
      const deciding = open({
        graceMs: 0,
        waitMs: 50,
        adapter: {
          ...reached,
          list: async (prefix) => {
            // It has read which decisions count, and looks up which of them no run took up.
            if (when === 'is restored' && prefix.endsWith(':held:')) {
              await abandonOnce();
            }
            return shared.list(prefix);
          },
          swap: async (key, prev, next) => {
            if (when === 'begins' && key === 'session:t') {
              await abandonOnce();
            }
            return (await reached.swap?.(key, prev, next)) ?? false;
          },
        },
      });
      await ask(deciding);
      await settled(deciding);
      isCutOff = true;
      await deciding
        .execute(allow('a'), {
          ...from('bob'),
          keptSteers: 'drop',
        })
        .catch(() => undefined);
      await settled(deciding);
      await mark(storage, STUCK);
      await keepSteer(storage, 'and this');
      const abandoned = RecordSchema.parse(await storage.get('session:t')).turn?.executionId;
      isCutOff = false;
      isOpening = true;
      await ask(deciding).catch(() => undefined);
      await settled(deciding);
      assert(abandon);
      // Sent before the turn was abandoned, that copy went with it. Sent after, it is new.
      await ask(deciding);
      await settled(deciding);
      expect(offered).toEqual([
        'alice_tool',
        'alice_tool',
      ]);
      const { steers, turn } = RecordSchema.parse(await storage.get('session:t'));
      expect(turn?.executionId).toBeString();
      expect(turn?.executionId).not.toBe(abandoned);
      // Bob's approval went with the first turn: it drops no steer that the thread kept.
      expect(JSON.stringify(steers ?? []) + requests.at(-1)).toContain('and this');
    });
  }

  it('is not brought back by a wake', async () => {
    const { storage, offered, open } = thread([
      'a',
    ]);
    const elsewhere = open({
      graceMs: 0,
    });
    let isOpening = false;
    const waking = open({
      graceMs: 0,
      adapter: {
        ...storage,
        swapGuarded: undefined,
        swap: async (key, prev, next) => {
          if (isOpening && key === 'session:t') {
            isOpening = false;
            await elsewhere.abort(THREAD);
          }
          return (await storage.swap?.(key, prev, next)) ?? false;
        },
      },
    });
    await ask(waking);
    await settled(waking);
    isOpening = true;
    await waking.wake(THREAD);
    await settled(waking);
    expect(isOpening).toBeFalse();
    expect(offered).toHaveLength(1);
    expect(RecordSchema.parse(await storage.get('session:t')).turn).toBeUndefined();
  });
});

describe('a decision that drops kept steers', () => {
  const dropping: ExecuteOptions = {
    ...THREAD,
    keptSteers: 'drop',
  };

  it('leaves one that was sent after a run took it up, though that run was cut', async () => {
    const { storage, tools, requests, open } = thread([
      'a',
    ]);
    let isDown = false;
    const whileUp = async <T>(run: () => Promise<T>): Promise<T> => {
      if (isDown) {
        throw new Error('down');
      }
      return run();
    };
    const harness = open({
      graceMs: 0,
      adapter: {
        ...storage,
        set: (key, value) => whileUp(() => storage.set(key, value)),
        swap: (key, prev, next) =>
          whileUp(async () => (await storage.swap?.(key, prev, next)) ?? false),
      },
    });
    await ask(harness);
    await settled(harness);
    tools.onRun = async () => {
      tools.onRun = async () => undefined;
      isDown = true;
      return undefined;
    };
    await harness.execute(allow('a'), dropping).catch(() => undefined);
    await settled(harness);
    expect(isDown).toBe(true);
    isDown = false;
    await freeLease(storage);
    await keepSteer(storage, 'and this');
    await harness.wake(THREAD);
    await settled(harness);
    expect(requests.at(-1)).toContain('and this');
  });

  it('drops those kept before it, and none sent once the turn had parked again', async () => {
    const { storage, requests, open } = thread([
      'a',
      'b',
    ]);
    const harness = open({
      graceMs: 0,
      steerWhileHeld: 'defer',
    });
    await ask(harness);
    await settled(harness);
    await keepSteer(storage, 'too early');
    await harness.execute(allow('a'), dropping);
    await until(holdsCall(harness, 'b'));
    await settled(harness);
    await keepSteer(storage, 'and this');
    await harness.execute(allow('b'), THREAD);
    await settled(harness);
    expect(requests.at(-1)).toContain('and this');
    expect(requests.at(-1)).not.toContain('too early');
  });

  it('leaves one that it dropped and that was sent again, to another host, as the turn ran', async () => {
    const { storage, tools, requests, open } = thread([
      'a',
    ]);
    const harness = open({
      graceMs: 0,
      steerWhileHeld: 'defer',
    });
    await ask(harness);
    await settled(harness);
    await keepSteer(storage, 'once more');
    tools.onRun = async () => {
      const { steers } = RecordSchema.parse(await storage.get('session:t'));
      expect(steers).toEqual([]);
      await keepSteer(storage, 'once more');
      return undefined;
    };
    await harness.execute(allow('a'), dropping);
    await settled(harness);
    await harness.wake(THREAD);
    await settled(harness);
    const { steers } = RecordSchema.parse(await storage.get('session:t'));
    const isKept = JSON.stringify(steers ?? []).includes('once more');
    expect(isKept || requests.some((text) => text.includes('once more'))).toBe(true);
  });

  it('leaves one that was sent after another host took up the turn it settled', async () => {
    const { storage, requests, open } = thread([
      'a',
    ]);
    const first = open({
      graceMs: 0,
    });
    await ask(first);
    await settled(first);
    await first.close();
    await mark(storage, STUCK);
    let isCutOff = true;
    const deciding = open({
      graceMs: 0,
      waitMs: 50,
      adapter: leaseless(storage, () => isCutOff),
    });
    await deciding
      .execute(
        {
          type: 'noetic:decision',
          action: 'restart',
        },
        dropping,
      )
      .catch(() => undefined);
    await settled(deciding);
    const { adapter, die } = mortal(storage);
    const other = open({
      graceMs: 5e3,
      adapter,
    });
    void other.wake(THREAD).catch(() => undefined);
    await until(() => requests.length === 2);
    await until(holdsCall(other, 'a'));
    die();
    await freeLease(storage);
    await keepSteer(storage, 'and this');
    isCutOff = false;
    await deciding.wake(THREAD);
    await settled(deciding);
    await deciding.execute(allow('a'), THREAD).catch(() => undefined);
    await settled(deciding);
    expect(requests.at(-1)).toContain('and this');
  });
});

describe('a turn that gets stuck as a harness is about to resume it', () => {
  it('waits to be settled', async () => {
    const { storage, offered, open } = thread([
      'a',
    ]);
    const first = open({
      graceMs: 0,
    });
    await ask(first);
    await settled(first);
    await first.close();
    let isStuck = false;
    const second = open({
      graceMs: 0,
      adapter: {
        ...storage,
        swap: async (key, prev, next) => {
          // Another host had the lease until now, and left the turn stuck.
          if (key === 'turn-lease:t' && !isStuck) {
            isStuck = true;
            await mark(storage, STUCK);
          }
          return (await storage.swap?.(key, prev, next)) ?? false;
        },
      },
    });
    await second.execute(allow('a'), from('bob')).catch(() => undefined);
    await settled(second);
    expect(RecordSchema.parse(await storage.get('session:t')).turn?.stuck).toEqual(STUCK.stuck);
    expect(offered).toEqual([
      'alice_tool',
    ]);
  });
});
