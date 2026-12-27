/** A thread whose every message calls a tool once, so that a test can count what each one did. */

import type {
  ContextData,
  ExecuteOptions,
  Step,
  StorageAdapter,
  ToolExecutionContext,
} from '@noetic-tools/types';
import { z } from 'zod';
import { loop } from '../../src/builders/loop-builder';
import { callModel, runCode } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import type { ParkConfig } from '../../src/harness/harness-options';
import { rootIdOf } from '../../src/runtime/context-impl';
import { startFakeOpenRouter } from '../_helpers';
import type { Storage } from './_worker';
import { gated, storageOf, THREAD } from './_worker';

//#region Model

const EntrySchema = z.looseObject({
  role: z.string().optional(),
  content: z.unknown().optional(),
  arguments: z.string().optional(),
});
const PartsSchema = z.array(
  z.looseObject({
    text: z.string(),
  }),
);

const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : PartsSchema.parse(content)
        .map(({ text }) => text)
        .join('');

/** Calls a tool once for each message, one that needs approval for `hold ...`, and then answers. */
function reply(input: ReadonlyArray<unknown>): unknown[] {
  const entries = input.map((entry) => EntrySchema.parse(entry));
  const texts = entries.filter(({ role }) => role === 'user').map(({ content }) => textOf(content));
  const called = new Set(entries.map((entry) => entry.arguments));
  const calls = [
    ...new Set(texts),
  ]
    .map((id) => ({
      type: 'function_call',
      id: `fc_${id}`,
      call_id: `call_${id}`,
      name: id.startsWith('hold') ? 'ask' : 'act',
      arguments: JSON.stringify({
        id,
      }),
      status: 'completed',
    }))
    .filter((call) => !called.has(call.arguments));
  if (calls.length > 0) {
    return calls;
  }
  return [
    {
      type: 'message',
      id: `msg_${texts.length}`,
      role: 'assistant',
      status: 'completed',
      content: [
        {
          type: 'output_text',
          text: `re: ${texts.at(-1)}`,
          annotations: [],
        },
      ],
    },
  ];
}

//#endregion

//#region Public API

/** Waits until `isTrue`, and resolves false when that takes too long. */
export async function until(isTrue: () => unknown, ms = 100): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (await isTrue()) {
      return true;
    }
    await Bun.sleep(1);
  }
  return false;
}

/** One run of the tool that a message calls. */
interface Effect {
  readonly text: string;
  readonly executionId: string;
  /** Storage had the result of an earlier run of it by then. */
  readonly isStored: boolean;
}

/** A turn that storage was given, in the order that they began. */
interface Turn {
  readonly executionId: string;
  readonly messageIds: ReadonlyArray<string>;
}

const TurnSchema = z.looseObject({
  turn: z
    .looseObject({
      executionId: z.string(),
      messageIds: z.array(z.string()),
    })
    .optional(),
});

const resultOf = (text: string): string => `did ${text}`;

/** `agent`, with `before` run ahead of it each time, also when the turn goes on. */
function withBefore(
  agent: Step<ContextData, string, string>,
  before: () => void,
): Step<ContextData, string, string> {
  return loop<ContextData, string, string>({
    id: 'before-then-agent',
    steps: [
      runCode<ContextData, string, string>({
        id: 'before',
        execution: {
          durable: false,
        },
        execute: async (input) => {
          before();
          return input;
        },
      }),
      agent,
    ],
    until: () => ({
      stop: true,
    }),
  });
}

export class CountedThread {
  readonly storage: StorageAdapter;
  readonly #effects: Effect[] = [];
  readonly #turns: Turn[] = [];
  readonly #held = new Map<string, PromiseWithResolvers<void>>();
  readonly #server = startFakeOpenRouter(reply);
  /** How far the clock of its hosts is ahead, in ms. */
  ahead = 0;

  constructor(kind: Exclude<Storage, 'none'>) {
    this.storage = storageOf(kind);
  }

  open(
    storage = this.storage,
    {
      park,
      before,
      ...options
    }: Pick<
      ConstructorParameters<typeof AgentHarness>[0],
      'approveToolCall' | 'connections' | 'steerWhileHeld' | 'triggerTurnOn'
    > & {
      park?: ParkConfig;
      /** Runs ahead of the model in each run of a turn. When it throws, the turn fails. */
      before?: () => void;
    } = {},
  ): AgentHarness {
    const input = z.object({
      id: z.string(),
    });
    const shape = {
      description: 'Has an effect',
      input,
      output: z.string(),
      execute: async (
        { id }: z.infer<typeof input>,
        { ctx }: ToolExecutionContext,
      ): Promise<string> => {
        const executionId = rootIdOf(ctx);
        this.#effects.push({
          text: id,
          executionId,
          isStored: await this.#hasStored(executionId, resultOf(id)),
        });
        await this.#held.get(id)?.promise;
        return resultOf(id);
      },
    };
    const agent = callModel<ContextData, string, string>({
      id: 'agent',
      model: 'test/model',
      tools: [
        tool({
          ...shape,
          name: 'act',
        }),
        tool({
          ...shape,
          name: 'ask',
          needsApproval: true,
        }),
      ],
    });
    return new AgentHarness({
      ...options,
      name: 'counted',
      params: {},
      now: () => Date.now() + this.ahead,
      agentGraph: before ? withBefore(agent, before) : agent,
      callModelDefaults: {
        provider: 'openrouter',
        apiKey: 'sk-test',
        baseUrl: this.#server.baseUrl,
      },
      environment: {
        storage: {
          adapter: gated(storage, (key, next) => this.#see(key, next)),
          park: {
            graceMs: 0,
            ...park,
          },
        },
      },
    });
  }

  /** Has the tool that `id` calls run until `letGo()`. */
  hold(id: string): void {
    this.#held.set(id, Promise.withResolvers());
  }

  /** Lets the tool that `id` called go on, or all of them. */
  letGo(id?: string): void {
    for (const [held, { resolve }] of this.#held) {
      if (id === undefined || held === id) {
        resolve();
        this.#held.delete(held);
      }
    }
  }

  /** Has the model refuse what it is asked next, which fails the turn. */
  refuseNext(): void {
    this.#server.refuseAt.add(this.#server.rounds.length + 1);
  }

  /** How often `text` had its effect. */
  countOf(text: string): number {
    return this.effectsOf(text).length;
  }

  /** The execution of each time that `text` had its effect. */
  effectsOf(text: string): string[] {
    return this.#effects.filter((effect) => effect.text === text).map((one) => one.executionId);
  }

  /** The execution of the last turn that began with `text`. */
  lastTurnOf(text: string): string | undefined {
    return this.#turns.findLast(({ messageIds }) => messageIds.includes(text))?.executionId;
  }

  /**
   * What is wrong with how often `text` had its effect since it had it `before` times. It has it in
   * one execution, and there again only when storage did not take its result. It has none when an
   * execution that had it before went on.
   */
  repeatsOf(text: string, before = 0): string {
    const effects = this.#effects.filter((effect) => effect.text === text);
    const since = effects.slice(before);
    const executions = new Set(since.map(({ executionId }) => executionId));
    if (executions.size > 1) {
      return `ran in ${executions.size} turns`;
    }
    const last = this.lastTurnOf(text);
    if (since.length === 0 && !effects.some(({ executionId }) => executionId === last)) {
      return 'never ran';
    }
    return since.slice(1).some(({ isStored }) => isStored) ? 'ran again though it was stored' : '';
  }

  async #hasStored(executionId: string, result: string): Promise<boolean> {
    for (const key of await this.storage.list(`execution:${executionId}:ledger:`)) {
      if (JSON.stringify(await this.storage.get(key))?.includes(result)) {
        return true;
      }
    }
    return false;
  }

  #see(key: string, next: unknown): void {
    if (key !== `session:${THREAD.threadId}` || next === undefined) {
      return;
    }
    const { turn } = TurnSchema.parse(next);
    if (turn && turn.executionId !== this.#turns.at(-1)?.executionId) {
      this.#turns.push(turn);
    }
  }

  /** The lease of whoever has it runs out. */
  async expire(): Promise<void> {
    const key = `turn-lease:${THREAD.threadId}`;
    const lease = await this.storage.get<object>(key);
    if (lease) {
      await this.storage.set(key, {
        ...lease,
        heldUntil: 0,
      });
    }
  }

  /** Everything that can still go on does, on each of `hosts`. */
  async finish(hosts: ReadonlyArray<AgentHarness>): Promise<void> {
    this.letGo();
    for (let i = 0; i < 3; i += 1) {
      for (const host of hosts) {
        await approve(host).catch(() => undefined);
        await host.wake(THREAD).catch(() => undefined);
        await host.waitForIdle();
      }
    }
  }

  stop(): void {
    this.letGo();
    this.#server.stop();
  }
}

/** Sends `text`, which is also the message's id. */
export const send = (
  host: AgentHarness,
  text: string,
  options: ExecuteOptions = {},
): Promise<void> =>
  host.execute(text, {
    ...options,
    ...THREAD,
    messageId: text,
  });

/** What whoever waits for the thread's turn on `host` hears. */
export const hear = (host: AgentHarness): Promise<string> =>
  Promise.race([
    host.getAgentResponse(THREAD).then(
      ({ text, parked }) => (parked ? 'parked' : text),
      (error: unknown) => String(error),
    ),
    Bun.sleep(500).then(() => 'nothing'),
  ]);

/** Approve the calls that the thread waits for: those that `text` made, or all. */
export async function approve(host: AgentHarness, text?: string): Promise<void> {
  for (const { callId } of await host.pending(THREAD)) {
    if (text === undefined || callId === `call_${text}`) {
      await host.execute(
        {
          type: 'noetic:decision',
          callId,
          action: 'allow',
        },
        THREAD,
      );
    }
  }
}

export const statusOf = async (host: AgentHarness, id: string): Promise<string> =>
  (await host.getStoredThread(THREAD.threadId))?.messages?.find((one) => one.id === id)?.status ??
  'unknown';

//#endregion
