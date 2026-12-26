/**
 * Programs that pay, written as text, and the hosts that run one turn of them until one ends it.
 *
 * `code1~i^retry[tool2=ann once3=bob@t!]`: a step with its kind, its number and, in brackets, the
 * steps that it starts: one after the other in `[]`, side by side in `{}`. `~i` gives the step another
 * input in each run, `~r` has it start its children the other way round on each second host, `/post`
 * makes a payment through another connection, `@t` gives it another time in its arguments, `!` has it
 * refused once, and with `^retry` a step fails once after its children are done. Who sees such an
 * error tries once more. A person has to allow a `gated` payment first. A `coder` is a coding agent of
 * the ACP kind, which calls for its parts with tools of ours. Payments to `both` are equal: nothing in them says which step makes them, and
 * those to `same` not even the input of their step.
 */

import assert from 'node:assert';
import type {
  AcpAgent,
  AcpAgentConnection,
  AcpSession,
  Context,
  ContextData,
  HeldCall,
  Step,
  StorageAdapter,
} from '@noetic-tools/types';
import { frameworkCast, isNoeticError } from '@noetic-tools/types';
import { z } from 'zod';
import { inParallel } from '../../src/builders/control-flow-builders';
import { loop } from '../../src/builders/loop-builder';
import { spawn } from '../../src/builders/spawn-builder';
import { callModel, invokeTool, runCode, step } from '../../src/builders/step-builders';
import { hold, tool } from '../../src/builders/tool-builder';
import {
  createInMemoryConnection,
  inMemoryRefusal,
} from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import { until } from '../../src/until/predicates';
import { sanitizeToolNameForWire } from '../../src/util/tool-name';
import { makeMessage, startFakeOpenRouter } from '../_helpers';
import { INDEPENDENT, scriptedVerifier } from '../verify/_helpers';
import { faulty, leaseElsewhere, storageOf, THREAD } from './_worker';

type Ctx = Context<ContextData>;
type Flow = Step<ContextData, unknown, string>;

//#region Programs

const PAYS = [
  'tool',
  'once',
  'effect',
  'gated',
] as const;
const HOLDS = [
  'code',
  'child',
  'coder',
  'paths',
  'graph',
  'checks',
  'agent',
  'loop',
] as const;
type Kind = (typeof PAYS)[number] | (typeof HOLDS)[number];

export interface Part {
  readonly kind: Kind;
  readonly n: number;
  readonly to: string;
  readonly isAnew: boolean;
  readonly isTurned: boolean;
  readonly isPosted: boolean;
  readonly isTimed: boolean;
  readonly isRefused: boolean;
  readonly isRetried: boolean;
  readonly isInOrder: boolean;
  readonly parts: ReadonlyArray<Part>;
}

const isPayment = ({ kind }: Pick<Part, 'kind'>): boolean => PAYS.some((one) => one === kind);

const PART =
  /^(tool|once|effect|gated|code|child|paths|graph|checks|agent|coder|loop)(\d+)(~i)?(~r)?(\/post)?(?:=(\w+))?(@t)?(!)?(\^retry)?/;

/** The parts of a program from its text. */
export function partsOf(text: string): Part[] {
  let rest = text;
  const read = (): Part[] => {
    const parts: Part[] = [];
    while (rest !== '' && !/^[\]}]/.test(rest)) {
      const found = PART.exec(rest);
      assert(found, `no part at '${rest}'`);
      const [all, kind, n, anew, turned, posted, to, timed, refused, retried] = found;
      rest = rest.slice(all.length);
      const opens = /^[[{]/.exec(rest)?.[0];
      rest = opens ? rest.slice(1) : rest;
      const inner = opens ? read() : [];
      rest = (opens ? rest.slice(1) : rest).trimStart();
      parts.push({
        kind: z
          .enum([
            ...PAYS,
            ...HOLDS,
          ])
          .parse(kind),
        n: Number(n),
        to: to ?? '',
        isAnew: anew !== undefined,
        isTurned: turned !== undefined,
        isPosted: posted !== undefined,
        isTimed: timed !== undefined,
        isRefused: refused !== undefined,
        isRetried: retried !== undefined,
        isInOrder: opens !== '{',
        parts: inner,
      });
    }
    return parts;
  };
  return read();
}

const allParts = (parts: ReadonlyArray<Part>): Part[] =>
  parts.flatMap((part) => [
    part,
    ...allParts(part.parts),
  ]);

/** Numbers from 0 to 1 that are the same for the same seed. */
export function randomOf(seed: number): () => number {
  let state = Math.imul(seed, 2654435761) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** The text of a program that `random` makes up. */
export function randomProgram(random: () => number): string {
  let n = 0;
  const some = (chance: number, text: string): string => (random() < chance ? text : '');
  const part = (depth: number): string => {
    n += 1;
    const number = n;
    const kinds: ReadonlyArray<Kind> =
      depth === 0
        ? PAYS
        : [
            ...PAYS,
            'tool',
            ...HOLDS,
            'agent',
          ];
    const kind = kinds[Math.floor(random() * kinds.length)];
    assert(kind);
    const head = `${kind}${number}${some(0.25, '~i')}`;
    const post = kind === 'tool' ? '' : some(0.3, '/post');
    if (
      isPayment({
        kind,
      })
    ) {
      if (random() < 0.4) {
        return `${head}${post}=${random() < 0.5 ? 'both' : 'same'}`;
      }
      return `${head}${post}=p${number}${some(0.2, '@t')}${some(0.15, '!')}`;
    }
    const inner = Array.from(
      {
        length: 1 + Math.floor(random() * 2.5),
      },
      () => part(depth - 1),
    ).join(' ');
    const failing = kind === 'agent' || kind === 'checks' ? '' : some(0.2, '^retry');
    return `${head}${some(0.3, '~r')}${failing}${random() < 0.5 ? `[${inner}]` : `{${inner}}`}`;
  };
  return Array.from(
    {
      length: 1 + Math.floor(random() * 3),
    },
    () => part(2),
  ).join(' ');
}

/** An agent whose calls are equal, in code that can try it again: to go behind a random program. */
export function randomCoder(random: () => number): string {
  const equal = random() < 0.5 ? 'both' : 'same';
  const calls = Array.from(
    {
      length: 1 + Math.floor(random() * 3),
    },
    (_none, at) => `tool${902 + at}=${equal}`,
  ).join(' ');
  return `code900${random() < 0.7 ? '^retry' : ''}[coder901[${calls}]]`;
}

//#endregion

//#region Runs

const PaymentSchema = z.object({
  to: z.string(),
  at: z.number().optional(),
  /** Which step makes it. None for one that others make too. */
  n: z.number().optional(),
});
type Payment = z.infer<typeof PaymentSchema>;

/** When a host dies: as soon as it has paid for a part, once a part is done, at one of its writes, or as
 * soon as that many answers are on record. */
export interface Death {
  readonly paid?: number;
  readonly done?: number;
  readonly write?: number;
  readonly answered?: number;
  /** Once this part is done another host takes the turn, and this one lives on beside it. */
  readonly taken?: number;
}

type Stored = 'plain' | 'swap' | 'guarded';

export interface Play {
  readonly program: string;
  /** One for each host but the last, which lives. */
  readonly deaths: ReadonlyArray<Death>;
  readonly graceMs?: number;
  /** What the storage can do. */
  readonly stored?: Stored;
  /** What a person says of a payment that was cut off. */
  readonly answers?: 'allow' | 'output' | (() => 'allow' | 'output');
  /** Whether the model gives its calls the same ids when it is asked again. */
  readonly hasSameIds?: boolean;
  readonly versions?: ReadonlyArray<string>;
  /** The name of the tool that pays. */
  readonly payTool?: string;
  /** A payment gives nothing back. */
  readonly isVoid?: boolean;
  /** A payment of the tool is on its way when its body ends: a person tells later that it arrived. */
  readonly isHeld?: boolean;
  /** The tool pays with a call of this operation, which is an action of its own. */
  readonly wraps?: 'once' | 'effect' | 'gated';
}

export interface Played {
  /** Who was paid, by each payment that really went out. */
  readonly paid: string[];
  /** The same, with the name of the tool that each was made by. */
  readonly paidBy: string[];
  /** Whom a host was about to pay, as often as it was, and by what. */
  readonly tried: string[];
  /** The parts whose payment was told as made: to the code that asked for it, or to its model. */
  readonly told: ReadonlySet<number>;
  /** Whom a person was asked about, as `allow` or `output` answered it. */
  readonly asked: Array<{
    readonly to: string;
    /** That and the name of the tool. */
    readonly payment: string;
    readonly said: 'allow' | 'output';
  }>;
  /** Of whom a person was asked to tell that the payment arrived. */
  readonly confirmed: string[];
  /** What a person allowed before it was made, once for each answer that a host took. */
  readonly approved: string[];
  /** How often a path of a graph was allowed to run again. */
  readonly allowedPaths: number;
  /** Steps that got something else than what their own call came to, and keys sent with other calls. */
  readonly wrong: string[];
  /** How many hosts the turn had. */
  readonly hosts: number;
  /** How often the turn stopped and was told to go on. */
  readonly stops: number;
  /** How many of those had another version of the code: going on runs what the old one did again. */
  readonly versionStops: number;
  /** The parts that failed after their children, once for each time that they did. */
  readonly failures: number[];
  /** A person can be asked about such a payment, and about the call that its tool made it with. */
  readonly isWrapped: boolean;
  readonly end: string;
}

const receiptOf = ({ to, at }: Omit<Payment, 'n'>): string => `paid ${to} ${at ?? '-'}`;
const isEqualToOthers = ({ to }: Pick<Part, 'to'>): boolean => to === 'both' || to === 'same';
const PAY = 'pay';
/** The connection that the tool pays through if it does so with a call (`Play.wraps`). */
const DESK = 'desk';
/** The name of the tool that stands for how `part` pays. */
const wayOf = ({ kind, isPosted }: Part, payTool: string): string =>
  kind === 'tool' ? payTool : `${isPosted ? 'post' : 'bank'}_${kind}`;
const paymentBy = (way: string, { to }: Pick<Payment, 'to'>): string => `${way} ${to}`;
const never = (): Promise<never> => new Promise(() => undefined);
/** An error with those that it was caused by, which may be several. */
const reasonOf = (error: unknown): string =>
  isNoeticError(error)
    ? `${error.message} ${JSON.stringify(error.noeticError, (_key, value: unknown) =>
        value instanceof Error ? reasonOf(value) : value,
      )}`
    : String(error);
const failureOf = (part: Part): string => `part ${part.n} fails.`;
const BUSY = 'the bank is busy';

/** The bank and the clock, which outlive each host. */
class World {
  readonly paid: Payment[] = [];
  readonly paidBy: string[] = [];
  readonly tried: string[] = [];
  readonly told = new Set<number>();
  readonly asked: Played['asked'] = [];
  readonly wrong: string[] = [];
  readonly confirmed: string[] = [];
  readonly approved: string[] = [];
  private readonly receipts = new Map<string, string>();
  /** For each session of a coding agent, the calls that it knows the results of. */
  readonly sessions = new Map<string, Set<number>>();
  /** Which parts the bank refused already. */
  readonly refused = new Set<number>();
  private time = 0;
  readonly failures: number[] = [];
  stops = 0;
  versionStops = 0;
  hosts = 0;
  allowedPaths = 0;

  constructor(private readonly payTool: string) {}

  /** What a person is asked about `payment` for, by the `name` in the question. */
  asPayment(name: string, payment: Payment): string {
    return paymentBy(name.startsWith(`${DESK}_`) ? this.payTool : name, payment);
  }

  now(): number {
    this.time += 1;
    return this.time;
  }

  /** Pays once for each `key`. */
  pay(payment: Payment, way: string, key?: string): string {
    const receipt = receiptOf(payment);
    const earlier = key === undefined ? undefined : this.receipts.get(key);
    if (earlier !== undefined) {
      if (earlier !== receipt) {
        this.wrong.push(`the key of '${earlier}' came with '${receipt}'`);
      }
      return earlier;
    }
    if (key !== undefined) {
      this.receipts.set(key, receipt);
    }
    this.paid.push(payment);
    this.paidBy.push(paymentBy(way, payment));
    return receipt;
  }
}

interface HostOptions {
  readonly parts: ReadonlyArray<Part>;
  readonly world: World;
  readonly storage: StorageAdapter;
  readonly death?: Death;
  readonly graceMs: number;
  readonly version?: string;
  readonly model: string;
  readonly payTool: string;
  readonly isVoid: boolean;
  readonly isHeld: boolean;
  readonly wraps: Play['wraps'];
  /** The host before did the same the other way round. */
  readonly isTurned: boolean;
}

/**
 * A coding agent, whose process goes with its host. It makes a call for each part, one after the other,
 * and when its session is loaded again only those that it has no result of.
 */
function coderOf(
  { parts, n }: Part,
  { world, payTool }: Pick<HostOptions, 'world' | 'payTool'>,
): AcpAgent {
  return {
    specificationVersion: 'acp-v1',
    agentId: 'fake-coder',
    async connect({ host }): Promise<AcpAgentConnection> {
      const session = (sessionId: string): AcpSession => {
        const known = world.sessions.get(sessionId) ?? new Set<number>();
        world.sessions.set(sessionId, known);
        return {
          sessionId,
          availableCommands: [],
          async prompt({ signal }) {
            assert(host.tools);
            for (const part of parts.filter((one) => !known.has(one.n))) {
              const isDirect = part.kind === 'tool' && !part.isTimed;
              const { output, isError } = await host.tools.call({
                name: isDirect ? sanitizeToolNameForWire(payTool) : 'job',
                args: {
                  ...(!(isDirect && isEqualToOthers(part)) && {
                    n: part.n,
                  }),
                  ...(isDirect && {
                    to: part.to,
                  }),
                },
                agentCallId: `${sessionId}-${part.n}`,
                signal: signal ?? new AbortController().signal,
              });
              known.add(part.n);
              if (isDirect && !isError && !output.includes('rror')) {
                world.told.add(part.n);
              }
            }
            const said = `coder ${n}`;
            return {
              stopReason: 'end_turn',
              items: [
                makeMessage('assistant', said),
              ],
              text: said,
            };
          },
          async cancel() {},
          async setMode() {},
          async setModel() {},
        };
      };
      return {
        agentCapabilities: {
          loadSession: true,
        },
        authMethods: [],
        protocolVersion: 1,
        fingerprintFor: (): string => 'fake',
        async authenticate() {},
        newSession: async () => session(crypto.randomUUID()),
        loadSession: async ({ sessionId }) => session(sessionId),
        async close() {},
      };
    },
  };
}

/** One host, which runs the turn until it ends or the host dies. */
class Host {
  readonly harness: AgentHarness;
  private readonly life;
  private readonly failed = new Set<number>();
  private readonly byNumber: ReadonlyMap<number, Part>;
  private isDead = false;
  private isReplaced = false;
  private answers = 0;

  constructor(private readonly options: HostOptions) {
    const { parts, death, graceMs, version, model } = options;
    this.byNumber = new Map(
      allParts(parts).map((part) => [
        part.n,
        part,
      ]),
    );
    this.life = faulty(options.storage, 'is the last of its host');
    if (death?.write !== undefined) {
      this.life.arm(death.write);
    }
    this.harness = new AgentHarness({
      name: 'pays',
      version,
      params: {},
      callModelDefaults: {
        provider: 'openrouter',
        apiKey: 'sk-test',
        baseUrl: model,
      },
      connections: {
        bank: this.connection('bank'),
        post: this.connection('post'),
        [DESK]: this.connection(DESK),
      },
      verification: scriptedVerifier(),
      agentGraph: runCode<ContextData, string, string>({
        id: 'root',
        execute: async (_input, ctx) => `all ${await this.each(parts, true, ctx)}`,
      }),
      environment: {
        storage: {
          adapter: this.life.storage,
          park: {
            graceMs,
            autoWake: true,
          },
        },
      },
    });
  }

  private connection(name: string) {
    const wayTo = (op: string): string => (name === DESK ? this.options.payTool : `${name}_${op}`);
    return {
      provider: createInMemoryConnection({
        instance: name,
        senses: {
          net: INDEPENDENT,
        },
        operations: {
          once: {
            once: true,
            run: (args, { idempotencyKey }) =>
              this.pay(PaymentSchema.parse(args), wayTo('once'), idempotencyKey),
          },
          effect: {
            effects: true,
            run: (args) => this.pay(PaymentSchema.parse(args), wayTo('effect')),
          },
          gated: {
            effects: true,
            run: (args) => this.pay(PaymentSchema.parse(args), wayTo('gated')),
          },
          notes: {
            once: true,
            effects: true,
            run: () => 'noted',
          },
        },
      }),
      policy: {
        approve: [
          'gated',
        ],
      },
    };
  }

  /** Whether another host is to go on with the turn. */
  get hasDied(): boolean {
    return this.isGone || this.isReplaced;
  }

  /** Whether it lives on beside the host that has the turn now. */
  get isLeft(): boolean {
    return this.isReplaced && !this.isGone;
  }

  private get isGone(): boolean {
    return this.isDead || this.life.isHit();
  }

  /** What `does` comes to, unless the host dies first: storage no longer answers it then. */
  async orDies(does: Promise<unknown>): Promise<void> {
    let isDone = false;
    const done = does.then(
      () => {
        isDone = true;
      },
      (error: unknown) => {
        isDone = true;
        if (!this.hasDied) {
          throw error;
        }
      },
    );
    const died = async (): Promise<void> => {
      while (!isDone && !this.hasDied) {
        await Bun.sleep(2);
      }
    };
    await Promise.race([
      done,
      died(),
    ]);
  }

  noteAnswer({ reason, name, args }: HeldCall): void {
    if (reason === 'approval' && !this.hasDied) {
      const { world } = this.options;
      world.approved.push(world.asPayment(name, PaymentSchema.parse(args)));
    }
    this.answers += 1;
    if (this.options.death?.answered === this.answers) {
      this.die();
    }
  }

  die(): void {
    this.isDead = true;
    this.life.die();
  }

  private async pay(payment: Payment, way: string, key?: string): Promise<string | undefined> {
    if (this.isGone) {
      return never();
    }
    const { n } = payment;
    const { world, death, isVoid } = this.options;
    const part = n === undefined ? undefined : this.byNumber.get(n);
    world.tried.push(paymentBy(way, payment));
    if (part?.isRefused && !world.refused.has(part.n)) {
      world.refused.add(part.n);
      throw part.kind === 'tool' && !this.options.wraps
        ? new Error(BUSY)
        : inMemoryRefusal('not_found', BUSY);
    }
    const receipt = world.pay(payment, way, key);
    if (death?.paid !== undefined && death.paid === (n ?? this.partTo(payment.to, way))) {
      this.die();
    }
    await Bun.sleep(1);
    if (this.isGone) {
      return never();
    }
    return isVoid ? undefined : receipt;
  }

  /** The first part that pays like that. */
  private partTo(to: string, way: string): number | undefined {
    return [
      ...this.byNumber.values(),
    ].find((part) => part.to === to && wayOf(part, this.options.payTool) === way)?.n;
  }

  private tools(): ReturnType<typeof tool>[] {
    return [
      this.payTool(),
      tool({
        name: 'job',
        description: 'does one part',
        input: z.object({
          n: z.number(),
        }),
        output: z.string(),
        execute: ({ n }, ctx) => {
          const part = this.byNumber.get(n);
          assert(part);
          return this.run(part, frameworkCast<Ctx>(ctx.ctx));
        },
      }),
    ].map((one) => frameworkCast<ReturnType<typeof tool>>(one));
  }

  private payTool() {
    return tool({
      name: this.options.payTool,
      description: 'pays',
      input: PaymentSchema,
      output: z.string().optional(),
      durable: true,
      execute: async (payment, ctx) => {
        const { wraps, payTool } = this.options;
        const receipt = wraps
          ? await frameworkCast<Ctx>(ctx.ctx).harness.run(
              frameworkCast<Step<ContextData, undefined, string>>(
                step.call({
                  id: 'send',
                  connection: DESK,
                  op: wraps,
                  args: payment,
                }),
              ),
              undefined,
              frameworkCast<Ctx>(ctx.ctx),
            )
          : await this.pay(payment, payTool);
        return this.options.isHeld
          ? frameworkCast<string>(
              hold({
                request: 'has it arrived?',
              }),
            )
          : receipt;
      },
    });
  }

  private async each(parts: ReadonlyArray<Part>, isInOrder: boolean, ctx: Ctx): Promise<string> {
    if (!isInOrder) {
      return (await Promise.all(parts.map((part) => this.run(part, ctx)))).join();
    }
    const done: string[] = [];
    for (const part of parts) {
      done.push(await this.run(part, ctx));
    }
    return done.join();
  }

  private stepOf(part: Part, payment: Payment): Flow {
    if (isPayment(part)) {
      return frameworkCast<Flow>(
        part.kind === 'tool'
          ? invokeTool({
              id: 'pay',
              tool: this.payTool(),
              args: payment,
            })
          : step.call({
              id: 'pay',
              connection: part.isPosted ? 'post' : 'bank',
              op: part.kind,
              args: payment,
            }),
      );
    }
    if (part.kind === 'agent') {
      return frameworkCast<Flow>(
        spawn({
          id: 'agent',
          child: callModel({
            id: 'model',
            model: 'test/model',
            tools: this.tools(),
          }),
        }),
      );
    }
    if (part.kind === 'checks') {
      return this.checks(part);
    }
    if (part.kind === 'coder') {
      return frameworkCast<Flow>(
        step.acpAgent({
          id: 'coder',
          agent: coderOf(part, this.options),
          prompt: `part ${part.n}`,
          tools: this.tools(),
        }),
      );
    }
    const paths = part.parts.map((one) =>
      runCode<ContextData, unknown, string>({
        id: `path-${one.n}`,
        execute: (_input, ctx) => this.run(one, ctx),
      }),
    );
    if (part.kind === 'paths') {
      return frameworkCast<Flow>(
        inParallel<ContextData, unknown, string>({
          id: 'paths',
          mode: 'all',
          paths,
          merge: (results: string[]) => this.end(part, results.join()),
        }),
      );
    }
    if (part.kind === 'graph') {
      return frameworkCast<Flow>(
        inParallel<ContextData, unknown, string>({
          id: 'graph',
          mode: 'settle',
          // A path that fails is held for a person.
          onFailure: 'hold',
          paths,
          merge: (results) => this.end(part, results.map(({ status }) => status).join()),
        }),
      );
    }
    if (part.kind === 'loop') {
      return this.loops(part);
    }
    const code = runCode<ContextData, unknown, string>({
      id: 'code',
      execute: async (_input, ctx) =>
        this.end(part, await this.each(this.childrenOf(part), part.isInOrder, ctx)),
    });
    return part.kind === 'code'
      ? code
      : frameworkCast<Flow>(
          spawn({
            id: 'child',
            child: code,
          }),
        );
  }

  /** A loop with an iteration that does the parts. */
  private loops(part: Part): Flow {
    return frameworkCast<Flow>(
      loop<ContextData, unknown, string>({
        id: 'loop',
        steps: [
          runCode<ContextData, unknown, string>({
            id: 'iteration',
            execute: async (_input, ctx) =>
              this.end(part, await this.each(this.childrenOf(part), part.isInOrder, ctx)),
          }),
        ],
        until: until.maxSteps(1),
      }),
    );
  }

  /** A verification whose `act` runs the parts, and does something with the connection too. */
  private checks(part: Part): Flow {
    return frameworkCast<Flow>(
      step.verify({
        id: 'checks',
        subject: 'bank',
        expect: [
          {
            kind: 'sense',
            sense: 'net',
            match: '201',
          },
        ],
        act: [
          frameworkCast<Step>(
            runCode<ContextData, unknown, string>({
              id: 'acts',
              execute: (_input, ctx) => this.each(this.childrenOf(part), part.isInOrder, ctx),
            }),
          ),
          frameworkCast<Step>(
            step.call({
              id: 'notes',
              connection: 'bank',
              op: 'notes',
              args: {},
            }),
          ),
        ],
      }),
    );
  }

  private childrenOf({ parts, isTurned }: Part): ReadonlyArray<Part> {
    return isTurned && this.options.isTurned ? parts.toReversed() : parts;
  }

  /** What a part comes to, unless it is to fail once first. */
  private end(part: Part, result: string): string {
    if (part.isRetried && !this.failed.has(part.n)) {
      this.failed.add(part.n);
      this.options.world.failures.push(part.n);
      throw new Error(failureOf(part));
    }
    return result;
  }

  private async run(part: Part, ctx: Ctx): Promise<string> {
    const { world, death, isVoid } = this.options;
    const payment = {
      to: part.to,
      ...(!isEqualToOthers(part) && {
        n: part.n,
      }),
      ...(part.isTimed && {
        at: world.now(),
      }),
    };
    const time = part.isAnew ? ` at ${world.now()}` : '';
    const go = (): Promise<string> =>
      ctx.harness.run(
        this.stepOf(part, payment),
        `part ${part.to === 'same' ? part.to : part.n}${time}`,
        ctx,
      );
    const result = await go().catch((error: unknown) => {
      const text = reasonOf(error);
      const isOwn =
        (part.isRetried && text.includes(failureOf(part))) ||
        (part.isRefused && text.includes(BUSY));
      if (!isOwn) {
        throw error;
      }
      return go();
    });
    if (this.hasDied) {
      return never();
    }
    const isOwn = result === receiptOf(payment) || (isVoid && (result ?? undefined) === undefined);
    if (isPayment(part) && !isOwn) {
      world.wrong.push(`part ${part.n} wants '${receiptOf(payment)}' and got '${result}'`);
    }
    if (isPayment(part)) {
      world.told.add(part.n);
    }
    if (death?.done === part.n) {
      this.die();
      return never();
    }
    if (death?.taken === part.n) {
      this.isReplaced = true;
    }
    return result;
  }
}

const MAX_STOPS = 40;

/** What a person says to the question `held`. */
function answerTo(
  { reason, args, name }: HeldCall,
  world: World,
  says: () => 'allow' | 'output',
): 'allow' | 'output' {
  if (reason === 'path') {
    world.allowedPaths += 1;
    return 'allow';
  }
  const payment = PaymentSchema.parse(args);
  if (reason === 'result') {
    world.confirmed.push(payment.to);
    return 'output';
  }
  if (reason === 'approval') {
    return 'allow';
  }
  const said = says();
  world.asked.push({
    to: payment.to,
    payment: world.asPayment(name, payment),
    said,
  });
  return said;
}

/** Answers what `host` asks, until the turn is over or the host dies. */
async function serve(host: Host, world: World, says: () => 'allow' | 'output'): Promise<string> {
  const { harness } = host;
  let end = '';
  const listen = async (): Promise<void> => {
    while (end === '' && !host.hasDied) {
      try {
        end = (await harness.getAgentResponse(THREAD)).text;
      } catch (error) {
        const isStuck = isNoeticError(error) && error.noeticError.kind === 'turn_stuck';
        world.stops += isStuck ? 1 : 0;
        world.versionStops += isStuck && reasonOf(error).includes('under version') ? 1 : 0;
        if (!isStuck || world.stops > MAX_STOPS) {
          end = `failed: ${reasonOf(error)}`;
          return;
        }
        await harness.execute(
          {
            type: 'noetic:decision',
            action: 'continue',
          },
          THREAD,
        );
      }
      await Bun.sleep(2);
    }
  };
  await host.orDies(
    harness.execute('go', {
      ...THREAD,
      messageId: 'm-1',
    }),
  );
  void listen();
  const said = new Set<string>();
  const last = Date.now() + 8e3;
  while (end === '' && !host.hasDied && Date.now() < last) {
    for (const held of await Promise.race([
      harness.pending(THREAD),
      Bun.sleep(20).then(() => []),
    ])) {
      const question = held.questionId ?? held.callId;
      if (said.has(question)) {
        continue;
      }
      said.add(question);
      const answer = answerTo(held, world, says);
      await host.orDies(
        harness.execute(
          {
            type: 'noetic:decision',
            callId: held.callId,
            questionId: held.questionId,
            argsHash: held.argsHash,
            ...(answer === 'allow'
              ? {
                  action: 'allow',
                }
              : {
                  output: receiptOf(PaymentSchema.parse(held.args)),
                }),
          },
          THREAD,
        ),
      );
      host.noteAnswer(held);
    }
    await Bun.sleep(1);
  }
  return host.hasDied ? 'died' : end || 'open';
}

/** What the last host finds in storage: nothing of an earlier one lands any more. */
async function copyOf(from: StorageAdapter, stored: Stored): Promise<StorageAdapter> {
  const to = storageOf(stored);
  for (const key of await from.list('')) {
    if (!key.includes('lease')) {
      await to.set(key, structuredClone(await from.get(key)));
    }
  }
  return to;
}

const text = (output: string): object => ({
  type: 'message',
  id: `m-${crypto.randomUUID()}`,
  role: 'assistant',
  status: 'completed',
  content: [
    {
      type: 'output_text',
      text: output,
      annotations: [],
    },
  ],
});

const InputSchema = z.array(
  z.looseObject({
    type: z.string().optional(),
    call_id: z.string().optional(),
    output: z.string().optional(),
  }),
);

/** A model that calls a tool for each part of the agent that asks, and then says that it is done. */
function modelOf(
  parts: ReadonlyArray<Part>,
  {
    hasSameIds,
    payTool,
    world,
  }: {
    hasSameIds: boolean;
    payTool: string;
    world: World;
  },
) {
  /** Which part each call is for that pays by itself. */
  const pays = new Map<string, number>();
  const byNumber = new Map(
    allParts(parts).map((part) => [
      part.n,
      part,
    ]),
  );
  return startFakeOpenRouter((input) => {
    const agent = byNumber.get(Number(/part (\d+)/.exec(JSON.stringify(input))?.[1]));
    assert(agent);
    for (const { type, call_id: id = '', output = '' } of InputSchema.parse(input)) {
      const n = pays.get(id);
      if (type === 'function_call_output' && n !== undefined && !output.includes('rror')) {
        world.told.add(n);
      }
    }
    if (JSON.stringify(input).includes('"function_call_output"')) {
      return [
        text(`agent ${agent.n}`),
      ];
    }
    return agent.parts.map((part) => {
      const id = hasSameIds ? `c-${part.n}` : `c-${crypto.randomUUID()}`;
      const isDirect = part.kind === 'tool' && !part.isTimed;
      if (isDirect) {
        pays.set(id, part.n);
      }
      return {
        type: 'function_call',
        id: `f-${id}`,
        call_id: id,
        name: isDirect ? sanitizeToolNameForWire(payTool) : 'job',
        arguments: JSON.stringify({
          ...(!(isDirect && isEqualToOthers(part)) && {
            n: part.n,
          }),
          ...(isDirect && {
            to: part.to,
          }),
        }),
        status: 'completed',
      };
    });
  });
}

/** Runs one turn of `program` through its hosts. */
export async function play({
  program,
  deaths,
  graceMs = 0,
  stored = 'swap',
  answers = 'allow',
  hasSameIds = false,
  versions,
  payTool = PAY,
  isVoid = false,
  isHeld = false,
  wraps,
}: Play): Promise<Played> {
  const parts = partsOf(program);
  const world = new World(payTool);
  const model = modelOf(parts, {
    hasSameIds,
    payTool,
    world,
  });
  const says = (): 'allow' | 'output' => (typeof answers === 'function' ? answers() : answers);
  let storage: StorageAdapter = storageOf(stored);
  let end = 'died';
  const left: Host[] = [];
  try {
    for (let at = 0; end === 'died' && at <= deaths.length; at += 1) {
      world.hosts += 1;
      const host = new Host({
        parts,
        world,
        storage,
        death: deaths[at],
        graceMs,
        version: versions?.[at],
        model: model.baseUrl,
        payTool,
        isVoid,
        isHeld,
        wraps,
        isTurned: at % 2 === 1,
      });
      end = await serve(host, world, says);
      if (host.isLeft && at < deaths.length) {
        // It does not know yet that the turn is not its own any more.
        left.push(host);
        await leaseElsewhere(storage, 0);
        continue;
      }
      host.die();
      storage = await copyOf(storage, stored);
    }
  } finally {
    for (const host of left) {
      host.die();
    }
    model.stop();
  }
  return {
    paid: world.paid.map(({ to }) => to),
    paidBy: world.paidBy,
    tried: world.tried,
    told: world.told,
    asked: world.asked,
    wrong: world.wrong,
    confirmed: world.confirmed,
    approved: world.approved,
    stops: world.stops,
    versionStops: world.versionStops,
    failures: world.failures,
    hosts: world.hosts,
    allowedPaths: world.allowedPaths,
    isWrapped: wraps !== undefined,
    end,
  };
}

/** A turn may stop at what nobody knows the outcome of: a call, or the prompt of a coding agent. */
const ENDS_UNKNOWN = /connection_outcome_unknown|acp_outcome_unknown/;

/**
 * What is wrong with how a program went: payments nobody asked for, those that were told as made and
 * never were, and questions without end.
 */
export function faultsOf(
  program: string,
  {
    paidBy,
    tried,
    told,
    asked,
    approved,
    allowedPaths,
    versionStops,
    failures,
    wrong,
    hosts,
    isWrapped,
    end,
  }: Played,
  payTool = PAY,
): string[] {
  const parts = allParts(partsOf(program));
  const payments = parts.filter(isPayment);
  const faults = [
    ...wrong,
  ];
  const paymentOf = (part: Part): string => paymentBy(wayOf(part, payTool), part);
  for (const to of new Set(payments.map(paymentOf))) {
    const wanted = payments.filter((part) => paymentOf(part) === to);
    const went = paidBy.filter((one) => one === to).length;
    const about = asked.filter(({ payment }) => payment === to);
    // Code that tries again in place asks for the payment once more, which is a question of its own.
    const again = failures.filter((n) =>
      allParts(parts.find((part) => part.n === n)?.parts ?? []).some(
        (part) => paymentOf(part) === to,
      ),
    ).length;
    // To run a path again is no payment without end: each host can be cut off in one, and each retry.
    const inPaths = Math.min(allowedPaths, wanted.length * (hosts - 1 + again));
    const allowed = inPaths + versionStops + about.filter(({ said }) => said === 'allow').length;
    // One with a new time each run is another payment by its arguments: the turn stops there instead.
    if (!wanted.some((part) => part.isTimed) && went > wanted.length + allowed) {
      faults.push(`${to} was paid ${went} times, with ${wanted.length} due and ${allowed} allowed`);
    }
    // What a person gave the result of was made as they know it, though its host died before that.
    const given = about.filter(({ said }) => said === 'output').length;
    const toldOf = wanted.filter((part) => !part.isTimed && told.has(part.n)).length;
    if (went + given < toldOf) {
      faults.push(`${to} is told as paid ${toldOf} times, and was ${went} times`);
    }
    // A host that dies can have noted that it begins, and no more.
    const begun = tried.filter((one) => one === to).length + hosts - 1 + again;
    if (about.length > (isWrapped ? 2 : 1) * begun) {
      faults.push(`${about.length} questions about ${to}, for ${begun} payments begun`);
    }
    // One that was refused, or that code asks for once more, needs another allow.
    const allows = approved.filter((one) => one === to).length;
    const needed = wanted.length + wanted.filter((part) => part.isRefused).length + again + allowed;
    if (!wanted.some((part) => part.isTimed) && allows > needed) {
      faults.push(`${to} had to be allowed ${allows} times, where ${needed} are enough`);
    }
  }
  // Each is about a payment, or an agent, that a host was cut off in or that is tried again.
  const cuts = hosts - 1 + failures.length;
  const canAsk = parts.filter((part) => isPayment(part) || part.kind === 'coder').length;
  // In a graph that came back with other input, each path can be held up by each of them.
  const width = Math.max(
    1,
    ...parts.filter(({ kind }) => kind === 'graph').map((part) => part.parts.length),
  );
  if (allowedPaths > cuts * canAsk * width) {
    faults.push(`${allowedPaths} questions about paths, for ${cuts} cuts and ${canAsk} actions`);
  }
  if (!end.startsWith('all ') && !ENDS_UNKNOWN.test(end)) {
    faults.push(`it ended with '${end}'`);
  }
  return faults;
}

//#endregion
