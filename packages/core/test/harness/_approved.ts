/** One tool that a person has to approve, called by a model or by a step, on hosts that get cut off. */

import assert from 'node:assert';
import type {
  AgentHarnessContract,
  Context,
  ContextData,
  HeldCall,
  Step,
  StorageAdapter,
  Tool,
} from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { z } from 'zod';
import { callModel, invokeTool, runCode, step } from '../../src/builders/step-builders';
import { hold, tool } from '../../src/builders/tool-builder';
import { createInMemoryConnection } from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import { startFakeOpenRouter } from '../_helpers';
import type { Fault } from './_worker';
import { faulty, leaseElsewhere, storageOf, THREAD } from './_worker';

//#region Types

export const CALLERS = [
  'model',
  'step',
  'step.call',
  'a runCode body',
  "a model's tool body",
  "a step's tool body",
  'a child of an approved step',
  'a long operation',
] as const;
export type Caller = (typeof CALLERS)[number];
export type Kind = 'swap' | 'guarded';

/** When the turn is cut off. */
export const PHASES = [
  'before the tool starts',
  'while the tool runs',
  'before its result is on record',
  'after its result is on record',
  'once the turn is over',
] as const;
export type Phase = (typeof PHASES)[number];

/** What came of a turn that was cut off once. */
export interface Outcome {
  readonly phase: Phase;
  /** How often a person was asked again, once their answer had been taken. */
  readonly asked: number;
  readonly runs: number;
  /** The idempotency keys that the runs had. */
  readonly keys: number;
  /** Runs that began though the result was on record. */
  readonly needless: number;
  readonly end: string;
}

/**
 * What the answer is to that the turn is cut off after: whether the tool may run, the result it
 * left open, or what came of a durable one whose host died.
 */
export const QUESTIONS = [
  'approval',
  'result',
  'outcome',
] as const;
export type Question = (typeof QUESTIONS)[number];

export interface Options {
  readonly caller: Caller;
  readonly kind: Kind;
  readonly fault: Fault;
  /** 'approval' by default. */
  readonly question?: Question;
  /** The answer comes a second time once the turn was cut off. */
  readonly isTwice?: boolean;
  readonly isDurable?: boolean;
}

type Flow = Step<ContextData, string, string>;
type BeforePay = (harness: AgentHarnessContract, ctx: Context<ContextData>) => Promise<void>;

//#endregion

//#region Helpers

const RECEIPT = 'receipt-77';
const EntrySchema = z.looseObject({
  type: z.string().optional(),
});

/** Has the tool called once, and then says what it returned. */
function reply(input: ReadonlyArray<unknown>): unknown[] {
  const isDone = input.some((entry) => EntrySchema.parse(entry).type === 'function_call_output');
  return [
    isDone
      ? {
          type: 'message',
          id: 'msg_1',
          role: 'assistant',
          status: 'completed',
          content: [
            {
              type: 'output_text',
              text: RECEIPT,
              annotations: [],
            },
          ],
        }
      : {
          type: 'function_call',
          id: 'fc_1',
          call_id: 'call_1',
          name: 'pay',
          arguments: '""',
          status: 'completed',
        },
  ];
}

const modelWith = (pay: Tool): Flow =>
  callModel({
    id: 'agent',
    model: 'test/model',
    tools: [
      pay,
    ],
  });

const stepWith = (used: Tool): Flow =>
  frameworkCast<Flow>(
    invokeTool({
      id: used.name,
      tool: used,
      args: () => '',
    }),
  );

const operation = (op: string): Flow =>
  frameworkCast<Flow>(
    step.call({
      id: 'pay',
      connection: 'shop',
      op,
    }),
  );

/** Has a body ask for itself before it pays. */
const ask: BeforePay = async (harness, ctx) => {
  assert(harness.approve);
  const { action } = await harness.approve({
    toolName: 'pay',
    toolArgs: '',
    callId: 'own',
    ctx,
  });
  assert(action === 'allow');
};

export const quietly = (work: Promise<unknown>): Promise<unknown> => work.catch(() => undefined);

const RowSchema = z.looseObject({
  turn: z.unknown().optional(),
});

/** Whether the thread's turn is over, as storage has it. */
async function isOver(storage: StorageAdapter): Promise<boolean> {
  return RowSchema.parse(await storage.get(`session:${THREAD.threadId}`)).turn === undefined;
}

async function questionOn(host: AgentHarness): Promise<HeldCall> {
  const [call] = await host.pending(THREAD);
  if (!call) {
    throw new Error('nothing was asked');
  }
  return call;
}

/** Whether storage has what the tool returned. */
async function isStored(storage: StorageAdapter): Promise<boolean> {
  for (const key of await storage.list('execution:')) {
    if (key.includes(':ledger:') && JSON.stringify(await storage.get(key))?.includes(RECEIPT)) {
      return true;
    }
  }
  return false;
}

//#endregion

//#region Public API

export class Approved {
  readonly #server = startFakeOpenRouter(reply);
  readonly #hosts: AgentHarness[] = [];
  readonly #options: Required<Options>;
  readonly #keys: (string | undefined)[] = [];
  #needless = 0;
  #storage: StorageAdapter;
  /** Called by the tool as it runs, while set. */
  #during: (() => Promise<void>) | undefined;

  constructor(options: Options) {
    this.#options = {
      question: 'approval',
      isTwice: false,
      isDurable: options.question === 'outcome',
      ...options,
    };
    this.#storage = storageOf(options.kind);
  }

  /** What a person approves. */
  async #pay(idempotencyKey?: string): Promise<string> {
    this.#keys.push(idempotencyKey);
    this.#needless += (await isStored(this.#storage)) ? 1 : 0;
    await this.#during?.();
    return RECEIPT;
  }

  #tool(options: { needsApproval: boolean; before?: BeforePay }): Tool {
    const { question, isDurable } = this.#options;
    return tool({
      name: 'pay',
      description: 'Pays',
      input: z.string(),
      output: z.string(),
      needsApproval: options.needsApproval,
      durable: isDurable || undefined,
      execute: async (_args, { idempotencyKey, harness, ctx }) => {
        await options.before?.(harness, ctx);
        const receipt = await this.#pay(idempotencyKey);
        return question === 'result' ? hold() : receipt;
      },
    });
  }

  #flow(): Flow {
    const approved = {
      needsApproval: true,
    };
    const asking = {
      needsApproval: false,
      before: ask,
    };
    const flows: Record<Caller, () => Flow> = {
      model: () => modelWith(this.#tool(approved)),
      step: () => stepWith(this.#tool(approved)),
      'step.call': () => operation('shop.pay'),
      'a long operation': () => operation('shop.order'),
      'a runCode body': () =>
        runCode({
          id: 'pay',
          execute: async (_input, ctx) => {
            await ask(ctx.harness, ctx);
            return this.#pay();
          },
        }),
      "a model's tool body": () => modelWith(this.#tool(asking)),
      "a step's tool body": () => stepWith(this.#tool(asking)),
      'a child of an approved step': () => stepWith(this.#parent()),
    };
    return flows[this.#options.caller]();
  }

  /** A tool that a person approves too, and that has a step of its own pay. */
  #parent(): Tool {
    const child = stepWith(
      this.#tool({
        needsApproval: true,
      }),
    );
    return tool({
      name: 'order',
      description: 'Orders',
      input: z.string(),
      output: z.string(),
      needsApproval: true,
      execute: (args, { harness, ctx }) => harness.run(child, args, ctx),
    });
  }

  /** Another process, which outlives the hosts. Its long operation asks while a host waits for it. */
  readonly #shop = createInMemoryConnection({
    name: 'shop',
    instance: 'shop',
    operations: {
      'shop.pay': {
        run: (_args, { idempotencyKey }) => this.#pay(idempotencyKey),
      },
      'shop.order': {
        task: [
          {
            state: 'input_required',
            request: {
              id: 'q-1',
              message: 'Which receipt?',
            },
          },
        ],
        run: (_args, { idempotencyKey, answers }) => {
          assert(answers.get('q-1') === RECEIPT);
          return this.#pay(idempotencyKey);
        },
      },
    },
  });

  #open(storage: StorageAdapter): AgentHarness {
    const host = new AgentHarness({
      name: 'approved',
      params: {},
      agentGraph: this.#flow(),
      connections: {
        shop: {
          provider: {
            name: 'shop',
            connect: async () => [
              // Its own end of the connection: letting go of it does not end the shop.
              {
                ...this.#shop.connection,
                closed: new Promise(() => undefined),
                release: async () => undefined,
              },
            ],
          },
          policy: {
            approve: [
              'shop.pay',
            ],
          },
        },
      },
      callModelDefaults: {
        provider: 'openrouter',
        apiKey: 'sk-test',
        baseUrl: this.#server.baseUrl,
      },
      environment: {
        storage: {
          adapter: storage,
          park: {
            graceMs: 0,
            autoWake: false,
          },
          lease: {
            cut: {
              delayMs: 0,
            },
          },
        },
      },
    });
    this.#hosts.push(host);
    return host;
  }

  /** Has a host that is gone by now leave the question open. */
  async #asked(): Promise<HeldCall> {
    const first = this.#open(this.#storage);
    await first.execute('go', {
      ...THREAD,
      messageId: 'm-1',
    });
    await first.getAgentResponse(THREAD);
    const call = await questionOn(first);
    if (this.#options.caller === 'a child of an approved step') {
      await answer(first, call);
      await first.waitForIdle();
      const inner = await questionOn(first);
      await first.close();
      return inner;
    }
    if (this.#options.question === 'approval') {
      await first.close();
      return call;
    }
    if (this.#options.question === 'result') {
      await answer(first, call);
      await first.waitForIdle();
      const open = await questionOn(first);
      await first.close();
      return open;
    }
    const broken = faulty(this.#storage, 'fails');
    const dying = this.#open(broken.storage);
    const running = this.#hang();
    void quietly(answer(dying, call));
    await running;
    const next = await this.#replace(broken);
    await next.wake(THREAD);
    await next.waitForIdle();
    const open = await questionOn(next);
    await next.close();
    return open;
  }

  /** The tool does not end any more. Resolves once it runs. */
  #hang(): Promise<void> {
    const running = Promise.withResolvers<void>();
    this.#during = async () => {
      running.resolve();
      await new Promise(() => undefined);
    };
    return running.promise;
  }

  /** The host over `broken` is dead: another one, whose tool ends. */
  async #replace(broken: ReturnType<typeof faulty>): Promise<AgentHarness> {
    this.#during = undefined;
    broken.die();
    await leaseElsewhere(this.#storage, 0);
    return this.#open(this.#storage);
  }

  async #phase(): Promise<Phase> {
    if (this.#keys.length === 0) {
      return PHASES[0];
    }
    if (await isOver(this.#storage)) {
      return PHASES[4];
    }
    return (await isStored(this.#storage)) ? PHASES[3] : PHASES[2];
  }

  /** Goes on with the turn until it is over, and counts what a person is asked meanwhile. */
  async #finish(host: AgentHarness): Promise<number> {
    let asked = 0;
    for (let i = 0; i < 4; i += 1) {
      await quietly(host.wake(THREAD));
      await host.waitForIdle();
      for (const call of await host.pending(THREAD)) {
        // A durable tool that was cut off has a person say what came of it.
        const isExpected = this.#options.question === 'approval' && call.reason === 'outcome';
        asked += isExpected ? 0 : 1;
        await answer(host, call);
      }
    }
    await host.waitForIdle();
    return asked;
  }

  /** The turn is cut off at the operation `at` after the answer comes, or as the tool runs. */
  async cut(at: number | 'running'): Promise<Outcome | undefined> {
    const call = await this.#asked();
    const { fault } = this.#options;
    const broken = faulty(this.#storage, fault);
    const host = this.#open(broken.storage);
    const running = at === 'running' ? this.#hang() : undefined;
    if (at !== 'running') {
      broken.arm(at);
    }
    const answered = answer(host, call).then(
      () => host.waitForIdle(),
      () => 'refused' as const,
    );
    const isLast = fault === 'is the last of its host';
    const died = async (): Promise<void> => {
      while (!broken.isHit()) {
        await Bun.sleep(1);
      }
      await Bun.sleep(5);
    };
    const first = await Promise.race([
      answered,
      ...(running
        ? [
            running,
          ]
        : []),
      ...(isLast && at !== 'running'
        ? [
            died(),
          ]
        : []),
    ]);
    if (at !== 'running' && !broken.isHit()) {
      return undefined;
    }
    const phase = at === 'running' ? PHASES[1] : await this.#phase();
    broken.disarm();
    const next = at === 'running' || isLast ? await this.#replace(broken) : host;
    // One that did not land is given again. It is the first answer still.
    if (first === 'refused' || isLast) {
      await quietly(answer(next, call));
    }
    if (this.#options.isTwice) {
      await quietly(answer(next, call));
    }
    const asked = await this.#finish(next);
    if (this.#options.isTwice) {
      await quietly(answer(next, call));
      await quietly(next.wake(THREAD));
      await next.waitForIdle();
    }
    const end = await Promise.race([
      next.getAgentResponse(THREAD).then(
        ({ text, parked, cut }) => (parked ? 'parked' : cut ? 'cut' : text),
        (error: unknown) => String(error),
      ),
      Bun.sleep(300).then(() => 'nothing'),
    ]);
    return {
      phase,
      asked,
      runs: this.#keys.length,
      keys: new Set(this.#keys).size,
      needless: this.#needless,
      end,
    };
  }

  async stop(): Promise<void> {
    this.#server.stop();
    await Promise.race([
      Promise.allSettled(this.#hosts.map((host) => host.close())),
      Bun.sleep(5),
    ]);
  }
}

/** Answers `call`: with a go-ahead, or with what the tool returned. */
export const answer = (
  host: AgentHarness,
  { callId, questionId, reason }: Pick<HeldCall, 'callId' | 'questionId' | 'reason'>,
): Promise<void> =>
  host.execute(
    {
      type: 'noetic:decision',
      callId,
      questionId,
      ...(reason === 'approval'
        ? {
            action: 'allow',
          }
        : {
            output: RECEIPT,
          }),
    },
    THREAD,
  );

//#endregion
