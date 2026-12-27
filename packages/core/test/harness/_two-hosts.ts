/**
 * Runs a random script of messages, decisions, wakes and host deaths over hosts that
 * share one storage, and checks what the thread's record says became of them.
 *
 * Everything that could make two runs of a seed differ is virtual: the clock, the timers,
 * the model, and the order in which storage operations of the hosts land. A failing seed
 * can be run again.
 */

import type {
  ContextData,
  DecisionItem,
  DeliveryMode,
  ExecuteOptions,
  Item,
  PathsItem,
  Step,
  StorageAdapter,
  Tool,
  WorkflowDocument,
  WorkflowNode,
} from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { z } from 'zod';
import { flowFrom } from '../../src/builders/flow-source';
import { callModel } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { workflow } from '../../src/builders/workflow-step';
import { AgentHarness } from '../../src/harness/agent-harness';
import { leaseKey } from '../../src/runtime/durable/turn-lease';
import { heldCallOf } from '../../src/runtime/path-records';
import { fakeResponseStream } from '../_helpers';
import { Decisions, isSkipped } from './_decisions';
import { DeliveryChecks, textsOf, UserSchema, watchOpenings } from './_delivery-checks';
import type { StoredHold, StoredPath, StoredRecord } from './_stored-thread';
import {
  ADDITION_KEY,
  AdditionSchema,
  addition,
  CLOSED,
  FLOW_KEY,
  GRAPH_KEY,
  GraphSchema,
  HELD_KEY,
  HeldSchema,
  isCleared,
  isOpen,
  keysOf,
  LeaseSchema,
  PATH_KEY,
  PathSchema,
  RecordSchema,
  SESSION_KEY,
} from './_stored-thread';
import { onlyDecides, SETTLED, starterOf, TurnOffers } from './_turn-offers';
import type {
  Action,
  GraphChange,
  MessageOptions,
  Random,
  Script,
  ScriptStep,
} from './_two-hosts-scripts';
import { randomFrom } from './_two-hosts-scripts';
import { VirtualClock } from './_virtual-clock';

//#region Types

export interface Outcome {
  readonly problems: string[];
  readonly trace: string[];
}

interface Sent {
  text: string;
  host: Host;
  mode: DeliveryMode;
  /** The execution its decision was for. */
  decidedFor?: string;
  /** It carried decisions, so it is not sent again: they would be about another turn by then. */
  decides: boolean;
  options: MessageOptions;
  state: 'waiting' | 'accepted' | 'refused';
}

type Delivery = Pick<Sent, 'text' | 'host' | 'mode'> & {
  /** Its turn was rightly dropped, so that host has the message no more. */
  isOver?: boolean;
  /** The host took it. */
  isAccepted?: boolean;
  /** The host began a turn with it. */
  isBegun?: boolean;
  /**
   * The model refused a turn of the host that had the message, or gave it no answer until the turn
   * failed, or the host said that a turn with it had: whoever waits there was told so.
   */
  hasFailed?: boolean;
  /** Its host said since then that a turn with it was given up: whoever waits there was told so. */
  isCancelled?: boolean;
  /** The host put this copy on record, to wait or to run: the messages that were ahead of it there. */
  behind?: ReadonlySet<string>;
  /** What the record kept as it was sent there: all that the host can know to be ahead of it. */
  known?: ReadonlySet<string>;
  /** An `interrupt` sent with a decision about this turn, which was not running there: a steer of it. */
  steers?: string;
  /** Its host said that a turn ended before it began with the message. */
  isStoppedOpening?: boolean;
  /** An `interrupt` waited at the host as this was sent there. */
  isBehindInterrupt?: boolean;
};

interface Host {
  readonly name: string;
  readonly harness: AgentHarness;
  /** Decisions to abandon the turn that it is still taking. */
  abandons: number;
  /** Messages it has queued itself: those sent to it, and those kept behind a turn it ran. */
  readonly inHand: Set<string>;
  /** A message or a wake told it to drop kept steers. For decisions, see `TurnOffers.mayDrop`. */
  isDropping: boolean;
  isDead: boolean;
}

interface PendingOp {
  readonly host: Host;
  readonly name: string;
  land(): void;
  forget(): void;
}

//#endregion

const THREAD = {
  threadId: 't',
};

//#region Model

const OutputSchema = z.object({
  type: z.literal('function_call_output'),
  call_id: z.string(),
  output: z.string(),
});

/** The record of a round. */
const RoundSchema = z.object({
  kind: z.literal('callModel:round'),
  output: z.object({
    items: z.array(z.unknown()),
  }),
});

/** What came of a call, in the record of its round. */
const StoredOutputSchema = z.object({
  type: z.literal('function_call_output'),
  callId: z.string(),
  output: z.string(),
});

const RequestSchema = z.looseObject({
  model: z.string(),
  instructions: z.string().nullish(),
  input: z.array(z.unknown()),
  tools: z
    .array(
      z.looseObject({
        name: z.string().optional(),
      }),
    )
    .optional(),
});

const MessageIdsSchema = z.array(z.string());

function outputsOf(input: ReadonlyArray<unknown>): Array<z.infer<typeof OutputSchema>> {
  return input.flatMap((entry) => OutputSchema.safeParse(entry).data ?? []);
}

const CallSchema = z.object({
  type: z.literal('function_call'),
  call_id: z.string(),
  name: z.string(),
  arguments: z.string(),
});

/** Some providers give every call this id, or one that comes again as soon. */
const SAME_ID = 'tool_0';
const LOOK = 'look';

const lookArguments = (text: string): string =>
  JSON.stringify({
    text,
  });

function callsOf(input: ReadonlyArray<unknown>): Array<z.infer<typeof CallSchema>> {
  return input.flatMap((entry) => CallSchema.safeParse(entry).data ?? []);
}

/** Looks at the first message of `input` that it has not looked at, if there is one. */
function lookAt(input: ReadonlyArray<unknown>, round: number): unknown[] | undefined {
  const seen = new Set(callsOf(input).map((call) => call.arguments));
  const next = textsOf(input).find((text) => !seen.has(lookArguments(text)));
  return next === undefined
    ? undefined
    : [
        {
          type: 'function_call',
          id: `fc_${LOOK}@${round}`,
          call_id: SAME_ID,
          name: LOOK,
          arguments: lookArguments(next),
          status: 'completed',
        },
      ];
}

/** The calls of `input` that have no result, or one that is not theirs, and the results of no call. */
function unpaired(input: ReadonlyArray<unknown>): string[] {
  const open = new Map<string, string>();
  const wrong: string[] = [];
  for (const entry of input) {
    const call = CallSchema.safeParse(entry).data;
    if (call) {
      if (open.has(call.call_id)) {
        wrong.push(`${open.get(call.call_id)} has no result`);
      }
      open.set(call.call_id, call.name === LOOK ? call.arguments : call.call_id);
    }
    const result = OutputSchema.safeParse(entry).data;
    if (!result) {
      continue;
    }
    const of = open.get(result.call_id);
    open.delete(result.call_id);
    const isOfOther = result.output.startsWith('{') && result.output !== of;
    if (of === undefined || isOfOther) {
      wrong.push(`${result.output} is the result of ${of ?? 'no call'}`);
    }
  }
  return [
    ...wrong,
    ...Array.from(open.values(), (name) => `${name} has no result`),
  ];
}

const ReasoningSchema = z.object({
  type: z.literal('reasoning'),
  id: z.string(),
});

const AssistantSchema = z.looseObject({
  role: z.literal('assistant'),
});

const ItemIdSchema = z.object({
  id: z.string(),
});

/** What the model reasoned before `item`. Its id says what it led to. */
const reasoningFor = (item: unknown): unknown => ({
  type: 'reasoning',
  id: `rs_${ItemIdSchema.parse(item).id}`,
  summary: [],
});

/** The reasoning of `input` without what it led to right behind it, which a provider refuses. */
function loneReasoning(input: ReadonlyArray<unknown>): string[] {
  return input.flatMap((entry, at) => {
    const id = ReasoningSchema.safeParse(entry).data?.id;
    const next = input[at + 1];
    const nextId = ItemIdSchema.safeParse(next).data?.id;
    // The request leaves out the id of an answer.
    const isAnswer = id?.startsWith('rs_msg_') && AssistantSchema.safeParse(next).success;
    return id === undefined || isAnswer || id === `rs_${nextId}`
      ? []
      : [
          `${id} led to ${nextId ?? 'nothing'}`,
        ];
  });
}

/**
 * Asks for two guarded calls per `ask-…` message it has no results for, and answers otherwise.
 * The id of a call says what it is for, then `@` and what makes it the only one with that id.
 */
function reply(input: ReadonlyArray<unknown>, round: number, model: string): unknown[] {
  const done = new Set(outputsOf(input).map(({ call_id: id }) => id.replace(/@.*/, '')));
  const calls = textsOf(input)
    .filter((text) => text.startsWith('ask-'))
    .flatMap((text) =>
      [
        'a',
        'b',
      ].map((name) => ({
        name,
        // Each path of a graph has calls of its own.
        what: `${name}:${text}${model.replace(/^test\/(model)?/, '')}`,
      })),
    )
    .filter(({ what }) => !done.has(what))
    .map(({ name, what }, at) => ({
      name,
      id: `${what}@${round}.${at}`,
    }));
  if (calls.length > 0) {
    return calls.map(({ name, id }) => ({
      type: 'function_call',
      id: `fc_${id}`,
      call_id: id,
      name,
      arguments: JSON.stringify({
        callId: id,
      }),
      status: 'completed',
    }));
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

//#endregion

//#region World

/** The agent as the one path that an open graph starts with. */
const GRAPH: WorkflowDocument = {
  version: 1,
  root: {
    kind: 'inParallel',
    id: 'tasks',
    mode: 'settle',
    onFailure: 'hold',
    open: true,
    merge: 'results',
    paths: [
      {
        kind: 'callModel',
        id: 'agent',
        model: 'test/model',
        tools: [
          {
            type: 'a',
          },
          {
            type: 'b',
          },
        ],
      },
    ],
  },
};

const TTL_MS = 3e3;
/** Longer than any script runs: a host that is alive never gives up waiting for the lease. */
const WAIT_MS = 1e9;

function never<T>(): Promise<T> {
  return new Promise<T>(() => {});
}

class World {
  readonly problems: string[] = [];
  /** Messages that some turn on record had as its input. */
  private readonly taken = new Set<string>();
  readonly trace: string[] = [];
  readonly sent: Sent[] = [];
  readonly clock = new VirtualClock();
  private readonly store = new Map<string, string>();
  /** The host that last wrote each key. */
  private readonly writers = new Map<string, Host | undefined>();
  private readonly pending: PendingOp[] = [];
  private readonly random: Random;
  private hosts: Host[] = [];
  /**
   * Messages a turn took with it when it was rightly dropped: "what was sent before the turn was
   * given up goes with it" (spec 23a § After a turn has ended).
   */
  private readonly given = new Set<string>();
  /** Messages that were in storage at some time: the death of their host cannot lose them. */
  private readonly stored = new Set<string>();
  /** Messages delivered again, and how often a turn that had one ended with no answer, its history kept. */
  private readonly again = new Set<string>();
  private readonly unanswered = new Map<string, number>();
  /** Messages delivered again to a host that did not have their turn: it owes them a run or an answer. */
  private readonly owed = new Map<string, Host>();
  /** Every delivery, in the order made. */
  private readonly deliveries: Delivery[] = [];
  /** A host died since the last turn was on record. */
  private hasDiedSinceTurn = false;
  /** The host that last wrote the turn on record. */
  private turnHost: Host | undefined;
  /** The host that last ran it. A decision another one takes only marks the turn. */
  private runHost: Host | undefined;
  /** By execution: its input, and the steers that it applied besides. */
  /** Without a record: the messages of the turn that last began, of those before it, and of the last request. */
  private running: ReadonlyArray<string> = [];
  private earlier: ReadonlySet<string> = new Set();
  private asked: ReadonlyArray<string> = [];
  private readonly runs = new Map<
    string,
    {
      readonly input: Set<string>;
      readonly applied: Set<string>;
    }
  >();
  /** Executions that were on record at some time. */
  private readonly begun = new Set<string>();
  /** Executions that left the record with no answer, and how many deliveries had been made by then. */
  private readonly endedEarly = new Map<string, number>();
  /** The interrupts that a host had accepted, and not run, as the turn on record began. */
  private outstanding: ReadonlyArray<Delivery> = [];
  /**
   * The messages of the turn that `by` last took off the record, and what was sent of them before an
   * outstanding interrupt. Whether that is what replaced the turn shows as the next one begins.
   */
  private takenOff:
    | {
        readonly by: Host | undefined;
        readonly ids: Set<string>;
        readonly copies: ReadonlySet<Delivery>;
      }
    | undefined;
  /**
   * The turn that last left the record with no answer, the interrupts sent by then that were not its
   * own. That one of those starts the next turn shows that it replaced this one.
   */
  private cutShort:
    | {
        readonly by: ReadonlySet<string>;
        /** The turn itself, when it was parked. */
        readonly parked: StoredRecord['turn'];
      }
    | undefined;
  /** The turn whose model request gets no answer (`Script.hangsAt`), and its host. */
  private hanging:
    | {
        readonly host: string;
        readonly executionId: string | undefined;
      }
    | undefined;
  /** How many deliveries had been made when the turn on record began. */
  private sentAtBegin = 0;
  /** How many deliveries had been made when a turn was given up. */
  private readonly givenUpAt = new Map<string, number>();
  /** By execution, the messages that the record named as sent again since the turn was given up. */
  private readonly sentAgainOf = new Map<string, ReadonlySet<string>>();
  /** By message, the delivery that is the first of it since a turn that had it was given up or failed. */
  private readonly newSince = new Map<string, number>();
  /** The messages that a turn has begun with since then, if they were given up. */
  private readonly begunAnew = new Set<string>();
  /** The turns that had ended early when a message was last sent again. */
  private readonly endedBefore = new Map<string, ReadonlySet<string>>();
  /**
   * Steers dropped, as a message asked, by another host, and not sent again since:
   * "`keptSteers: 'drop'` ... clears those steers" (spec 23a § Sessions).
   */
  private readonly unwanted = new Set<string>();
  /**
   * The hosts that a decision about the turn that last left the record told to drop kept steers. The
   * `interrupt` that one of them has can have looked at that turn before another host cleared it.
   */
  private toldToDrop: ReadonlyArray<Host> = [];
  /** By execution, those that a decision about the turn told so, as of the last write before its `restart`. */
  private readonly toldBeforeRestart = new Map<string, ReadonlyArray<Host>>();
  /** How many messages had been sent when the last turn left the record. */
  private sentBeforeTurn = 0;
  private readonly offers: TurnOffers;
  private readonly decisions = new Decisions((problem) => this.problems.push(problem));
  private readonly order = new DeliveryChecks((problem) => this.problems.push(problem));
  /** The additions to the graph, by key, each with the revision of the graph that it made. */
  private readonly additions = new Map<string, number>();
  private lastAddition: PathsItem | undefined;
  private added = 0;
  /** Models that fail when asked. */
  private readonly failing = new Set<string>();
  private decided = 0;
  private woken = 0;
  private readonly calls = new Set<Promise<void>>();
  private rounds = 0;
  /** Requests and response bodies still being read on the real clock. */
  private serving = 0;
  private restarts = 0;
  private isHealing = false;
  private readonly immediate = setImmediate;

  constructor(private readonly script: Script) {
    this.random = randomFrom(script.seed ^ 0x5bd1e995);
    this.offers = new TurnOffers({
      ofHost: hasHook(script) ? HOST_TOOL : undefined,
      ofMessage: (id) => toolNameOf(id, this.optionsOf(id)),
      wasSent: (host, id) =>
        this.deliveries.some((delivery) => delivery.host.name === host && delivery.text === id),
      isUnheard: (executionId, key) => this.isUnheard(executionId, key),
    });
  }

  //#region Storage

  private operate<T>(host: Host, name: string, effect: () => T): Promise<T> {
    if (host.isDead) {
      return never();
    }
    return new Promise<T>((resolve, reject) => {
      this.pending.push({
        host,
        name,
        land: () => {
          try {
            const value = effect();
            if (!host.isDead) {
              resolve(value);
            }
          } catch (error) {
            reject(error);
          }
        },
        forget: () => {},
      });
    });
  }

  private put(host: Host | undefined, key: string, value: unknown): void {
    this.writers.set(key, host);
    const before = key === SESSION_KEY ? this.record() : undefined;
    const was = this.store.get(key);
    this.store.set(key, JSON.stringify(value));
    if (host && key.startsWith('execution:')) {
      this.observeDecision(host, key, was === undefined ? undefined : JSON.parse(was), value);
      this.observeRound(host, value);
      this.order.observeStep(key, value);
    }
    if (key === leaseKey('t')) {
      const { holder, term } = LeaseSchema.parse(value);
      this.offers.observeLease(holder, term);
    }
    if (key !== SESSION_KEY) {
      return;
    }
    const after = this.record();
    this.observe(host, before, after);
    this.order.observe({
      host: host?.name ?? 'script',
      before,
      after,
    });
    if (host && after) {
      this.offers.observeRecord(host.name, before, after);
    }
  }

  private adapterOf(host: () => Host): StorageAdapter {
    const read = (key: string) => {
      const value = this.store.get(key);
      return value === undefined ? null : JSON.parse(value);
    };
    const base: StorageAdapter = {
      get: (key) =>
        this.operate(host(), `get ${key}`, () => {
          const value = read(key);
          this.observeLookup(host(), key, value);
          return value;
        }),
      set: (key, value) =>
        this.operate(host(), `set ${key}`, () => {
          this.put(host(), key, value);
        }),
      delete: (key) =>
        this.operate(host(), `delete ${key}`, () => {
          this.observeClose(host(), key, read(key), null);
          this.store.delete(key);
        }),
      list: (prefix) =>
        this.operate(host(), `list ${prefix}`, () =>
          [
            ...this.store.keys(),
          ]
            .filter((key) => key.startsWith(prefix))
            .sort(),
        ),
    };
    if (this.script.storage === 'none') {
      return base;
    }
    const matches = (key: string, prev: unknown) =>
      (this.store.get(key) ?? null) === (prev === null ? null : JSON.stringify(prev));
    const withSwap: StorageAdapter = {
      ...base,
      swap: (key, prev, next) =>
        this.operate(host(), `swap ${key}`, () => {
          if (!matches(key, prev)) {
            return false;
          }
          this.put(host(), key, next);
          return true;
        }),
    };
    if (this.script.storage === 'swap') {
      return withSwap;
    }
    return {
      ...withSwap,
      swapGuarded: ({ key, prev, next, guard }) =>
        this.operate(host(), `swap? ${key}`, () => {
          if (!matches(key, prev) || !guard.check(read(guard.key))) {
            return false;
          }
          this.put(host(), key, next);
          return true;
        }),
    };
  }

  /** "A skipped call and the steer it was skipped for are stored together" (spec 08 § Steers). */
  private observeRound(host: Host, value: unknown): void {
    const { items = [] } = RoundSchema.safeParse(value).data?.output ?? {};
    const skipped = items
      .flatMap((item) => StoredOutputSchema.safeParse(item).data ?? [])
      .find(({ output }) => isSkipped(output));
    if (skipped && !items.some((item) => UserSchema.safeParse(item).success)) {
      this.problems.push(`${host.name} stored ${skipped.callId} as skipped with no message`);
    }
  }

  /** `host` wrote what is stored of a call, a path or the graph: was it to decide something? */
  private observeDecision(host: Host, key: string, before: unknown, after: unknown): void {
    if (isCleared(after)) {
      return;
    }
    const [, held, call = ''] = HELD_KEY.exec(key) ?? [];
    if (held !== undefined) {
      const hold = HeldSchema.parse(after);
      if (hold.resolution !== undefined && !isAnswered(before)) {
        this.offers.land(host.name, held, call, hold.answerId ?? '');
        this.decisions.land(host.name, held, call, hold);
        // It comes too late for a turn that is already to run from the top.
        const turn = this.record()?.turn;
        if (turn?.restart && turn.executionId === held) {
          this.decisions.restart(held);
        }
      }
      this.observeClose(host, key, before, after);
      return;
    }
    const [, path, callId = ''] = PATH_KEY.exec(key) ?? [];
    if (path !== undefined) {
      if (isDecidedAnew(before, after)) {
        const { decided } = PathSchema.parse(after);
        this.offers.land(host.name, path, callId, `path:${callId}:${decided?.argsHash}`);
      }
      return;
    }
    const [, graph] = GRAPH_KEY.exec(key) ?? [];
    if (graph !== undefined) {
      this.observeGraph(host, graph, before, after);
    }
  }

  /**
   * `host` lets nobody answer a call any more that nobody had answered. A turn that is gone, stuck
   * and given up, or to run from the top explains that. So does a steer that skips the call, which
   * the next model call has to show, and an `interrupt` that the host was sent, which has to end
   * the turn.
   */
  private observeClose(host: Host, key: string, before: unknown, after: unknown): void {
    const [, executionId, call = ''] = HELD_KEY.exec(key) ?? [];
    if (executionId === undefined || !isOpen(before) || (after !== null && isOpen(after))) {
      return;
    }
    const turn = this.record()?.turn;
    const isAnsweredNow = after !== null && isAnswered(after);
    const isOver =
      turn?.executionId !== executionId || turn.stuck !== undefined || turn.restart === true;
    if (!isAnsweredNow && !isOver) {
      this.decisions.skip(
        {
          host: host.name,
          about: executionId,
          steers: this.steersFor(host),
          isStopped: this.deliveries
            .slice(this.sentBeforeTurn)
            .some((sent) => sent.host === host && sent.mode === 'interrupt'),
        },
        call,
      );
    }
  }

  /**
   * The steers that `host` may skip a call for. One sent into a running turn is on record first.
   * One that the host had before the turn has no write of its own: the round stores it, with the
   * call it skips.
   */
  private steersFor(host: Host): Array<{
    text: string;
    copies: number;
  }> {
    const early = this.deliveries
      .slice(0, this.sentBeforeTurn)
      .filter(({ host: at, mode, isOver }) => at === host && !isOver && STEERS.has(mode))
      .map(({ text }) => text);
    const texts = new Set([
      ...(this.record()?.steers ?? []).map(({ id }) => id),
      ...early,
    ]);
    return Array.from(texts, (text) => ({
      text,
      copies: this.deliveries.filter((sent) => sent.text === text).length,
    }));
  }

  private observeGraph(host: Host, about: string, before: unknown, after: unknown): void {
    const was = GraphSchema.safeParse(before).data;
    const { nonce, pending, closed } = GraphSchema.parse(after);
    if (pending?.add && !was?.pending) {
      const revision = (was?.revision ?? 0) + 1;
      this.additions.set(pending.add.key, revision);
      this.offers.land(host.name, about, addition(pending.add.key), `graph:${nonce}@${revision}`);
    }
    if (closed && !was?.closed) {
      this.offers.land(host.name, about, CLOSED, `graph:${nonce}@closed`);
    }
  }

  /** `host` was sent an addition to the graph again, and sees that it was made. */
  private observeLookup(host: Host, key: string, value: unknown): void {
    const [, about] = ADDITION_KEY.exec(key) ?? [];
    const { revision } = AdditionSchema.safeParse(value).data ?? {};
    if (about === undefined || revision === undefined) {
      return;
    }
    const [graph] = this.storedOf(about, 'graph', GraphSchema);
    this.offers.find(host.name, about, `graph:${graph?.[1].nonce}@${revision}`);
  }

  /** What is stored under the execution as one of its calls, paths or graphs. */
  private storedOf<T>(
    executionId: string,
    what: 'held' | 'path' | 'graph',
    schema: z.ZodType<T>,
  ): Array<
    readonly [
      string,
      T,
    ]
  > {
    const prefix = `execution:${executionId}:${what}:`;
    return [
      ...this.store,
    ]
      .filter(([key]) => key.startsWith(prefix))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(
        ([key, value]) =>
          [
            key.slice(prefix.length),
            JSON.parse(value),
          ] as const,
      )
      .filter(([, value]) => !isCleared(value))
      .map(([key, value]) => [
        key,
        schema.parse(value),
      ]);
  }

  private isUnheard(executionId: string, key: string): boolean {
    const [graph] = this.storedOf(executionId, 'graph', GraphSchema);
    if (key === CLOSED) {
      return graph?.[1].isNews === true;
    }
    const revision = this.additions.get(key.replace(/^add:/, ''));
    if (graph && revision !== undefined) {
      return (
        revision > graph[1].revision || (graph[1].isNews === true && revision > graph[1].heard)
      );
    }
    const isNews = ({ resolution, taken, spent }: StoredHold): boolean =>
      resolution !== undefined && !taken && !spent;
    return (
      this.storedOf(executionId, 'held', HeldSchema).some(
        ([call, held]) => call === key && isNews(held),
      ) ||
      this.storedOf(executionId, 'path', PathSchema).some(
        ([callId, path]) => callId === key && path.isNews === true,
      )
    );
  }

  private record(): StoredRecord | undefined {
    const raw = this.store.get(SESSION_KEY);
    return raw === undefined ? undefined : RecordSchema.parse(JSON.parse(raw));
  }

  //#endregion

  //#region Checks

  /** Looks at every change of the thread's record: which turn left it, and whether it may. */
  private observe(
    host: Host | undefined,
    before: StoredRecord | undefined,
    after: StoredRecord | undefined,
  ): void {
    if (before?.turn && after?.turn && before.turn.executionId !== after.turn.executionId) {
      // One write ends a turn and begins the one that replaces it: first the one, then the other.
      const between = {
        ...after,
        turn: undefined,
        steers: before.steers,
      };
      this.checkReplaced(before.turn, before, {
        host,
        by: after.turn.messageIds,
      });
      this.observe(host, before, between);
      this.observe(host, between, after);
      return;
    }
    this.observePlaces(host, after);
    this.observeOwnCopies(host, before, after);
    this.observeGivenUp(host, before, after);
    this.observeTimeout(host, before?.turn, after?.turn);
    const turn = before?.turn;
    if (after?.turn) {
      this.hasDiedSinceTurn = false;
      this.begun.add(after.turn.executionId);
      this.checkOptions(host, before, after.turn);
    }
    this.observeUnwanted(host, before, after);
    // A message of a turn that was given up "runs as a new turn" (spec 23a § Sessions).
    if (after?.turn && this.endedEarly.has(after.turn.executionId)) {
      this.problems.push(`turn of ${after.turn.messageIds.join()} came back after its end`);
    }
    const kept = after?.steers.map(({ id }) => id).join();
    if (
      JSON.stringify(turn) !== JSON.stringify(after?.turn) ||
      kept !== before?.steers.map(({ id }) => id).join()
    ) {
      this.note(
        `${host?.name ?? 'script'}: turn ${describe(turn)} -> ${describe(after?.turn)} steers=${after?.steers.map((s) => s.id).join()}`,
      );
      if (!onlyDecides(turn, after?.turn)) {
        this.observeTurn(host, after?.turn);
      }
    }
    if (turn && turn.executionId === after?.turn?.executionId) {
      return;
    }
    if (turn) {
      this.observeLeft(host, turn, before, after);
    }
    if (after?.turn) {
      this.observeBegin(host, after.turn);
    }
  }

  /** The turn that got no answer from the model failed, and those who wait on `host` were told so. */
  private observeTimeout(
    host: Host | undefined,
    before: StoredRecord['turn'],
    after: StoredRecord['turn'],
  ): void {
    if (!host || !after?.stopped || before?.stopped) {
      return;
    }
    if (host.name === this.hanging?.host && after.executionId === this.hanging.executionId) {
      this.failDeliveries(host.name, after.messageIds);
    }
  }

  /** `host` said that a turn with the messages `texts` was given up. */
  private cancelDeliveries(host: Host, texts: ReadonlyArray<string>): void {
    for (const delivery of this.deliveries) {
      delivery.isCancelled ||= delivery.host === host && texts.includes(delivery.text);
    }
  }

  /** A turn of `host` that had the messages `texts` failed. */
  private failDeliveries(host: string, texts: ReadonlyArray<string>): void {
    for (const delivery of this.deliveries) {
      delivery.hasFailed ||= delivery.host.name === host && texts.includes(delivery.text);
    }
  }

  /**
   * Which of `texts`, the conversation of a request, are the messages of its turn. The others are
   * from turns before it, whose senders hear nothing of how this one ends.
   */
  private ownOf(texts: ReadonlyArray<string>): ReadonlyArray<string> {
    const turn = this.record()?.turn;
    if (!turn) {
      return texts.filter((text) => !this.earlier.has(text) || this.running.includes(text));
    }
    const applied = this.runs.get(turn.executionId)?.applied;
    return texts.filter((text) => turn.messageIds.includes(text) || applied?.has(text));
  }

  /** `turn`, the one of `before`, left the record. */
  private observeLeft(
    host: Host | undefined,
    turn: NonNullable<StoredRecord['turn']>,
    before: StoredRecord,
    after: StoredRecord | undefined,
  ): void {
    this.sentBeforeTurn = this.deliveries.length;
    if (after?.done.some((row) => row.executionId === turn.executionId)) {
      // It answered those sent again as it ran, too: which delivery that is about, nothing says.
      for (const id of turn.messageIds.filter((id) => this.newSince.has(id))) {
        this.markNew(id, Number.POSITIVE_INFINITY);
      }
      this.observeFinished(turn);
      return;
    }
    this.endedEarly.set(turn.executionId, this.deliveries.length);
    for (const id of turn.messageIds) {
      if (!turn.sentAgain?.includes(id)) {
        // One sent again before now can be the first, or have been a copy.
        const isSentAgain = this.deliveries.some(
          (delivery) => delivery.text === id && !delivery.isBegun && !delivery.isOver,
        );
        this.markNew(id, isSentAgain ? Number.POSITIVE_INFINITY : this.deliveries.length);
      }
    }
    this.decisions.stop(turn.executionId);
    this.cutShort = {
      by: new Set(
        this.deliveries.flatMap(({ text, mode }) =>
          mode === 'interrupt' && !turn.messageIds.includes(text) ? text : [],
        ),
      ),
      parked: turn.parked ? turn : undefined,
    };
    // It can have taken a message without having asked the model.
    this.observeRun(before, host?.name, [
      ...textsOf(after?.items ?? []),
      ...(turn.takenSteers ?? []),
    ]);
    const copies = this.goingWith(turn, host);
    const isMarked = copies === undefined || this.isGivenUp(turn, host);
    this.takenOff = isMarked
      ? undefined
      : {
          by: host,
          ids: new Set(turn.messageIds),
          copies,
        };
    this.observeDropped(turn, after, isMarked ? copies : undefined);
  }

  /**
   * `turn` is on record now. When it starts with an interrupt that `host` had not run as the last
   * turn began, and the same host took that one off, the interrupt replaced it: what no interrupt
   * had marked was a copy, and went with it (spec 23a § New or a copy).
   */
  private observeBegin(host: Host | undefined, turn: NonNullable<StoredRecord['turn']>): void {
    for (const id of turn.messageIds) {
      this.begunAnew.add(id);
    }
    const { by, ids = [], copies } = this.takenOff ?? {};
    const starter = starterOf(turn);
    const cutShort = this.cutShort;
    this.cutShort = undefined;
    if (cutShort?.by.has(starter)) {
      this.checkCopies(host, cutShort.parked, turn);
    }
    const isReplaced = this.outstanding.some(
      (delivery) => delivery.host === host && delivery.text === starter,
    );
    if (copies && by === host && isReplaced) {
      for (const id of ids) {
        this.given.add(id);
        if (this.endCopies(id, copies)) {
          this.given.delete(id);
          this.forgetPlace(id);
        }
      }
    }
    this.takenOff = undefined;
    this.sentAtBegin = this.deliveries.length;
    this.outstanding = this.deliveries.filter(
      ({ text, mode, isAccepted, isOver }) =>
        mode === 'interrupt' &&
        isAccepted &&
        !isOver &&
        !this.taken.has(text) &&
        !this.given.has(text),
    );
  }

  /**
   * A turn runs with the options of a message that its host had, or of the kept one that it
   * starts with: not of another that the host only found kept.
   */
  private checkOptions(
    host: Host | undefined,
    before: StoredRecord | undefined,
    turn: NonNullable<StoredRecord['turn']>,
  ): void {
    if (!this.script.isVaried || before?.turn?.executionId === turn.executionId) {
      return;
    }
    const kept = new Set(before?.steers.map((steer) => steer.id));
    const isOwn = (id: string): boolean => !kept.has(id) || host?.inHand.has(id) === true;
    const starter = starterOf(turn);
    const isFirstKept =
      starter === turn.messageIds[0] && turn.messageIds.every((id) => kept.has(id));
    const isAgain = before?.turn?.messageIds.join() === turn.messageIds.join();
    const expected = this.resourceOf(starter);
    if ((isOwn(starter) || isFirstKept || isAgain) && turn.resourceId === expected) {
      return;
    }
    this.problems.push(
      `turn of ${turn.messageIds.join()} ran for ${turn.resourceId}, not ${expected}, by ${starter}`,
    );
  }

  /**
   * An `interrupt` replaced the `parked` turn, and `host` begins the next one. What it was sent of the
   * parked turn's messages before the `interrupt` was a copy, which "is `dropped` with the turn"
   * (spec 23a § New or a copy). A turn that began after the `interrupt` was sent had messages that
   * the thread kept, which the `interrupt` spares.
   */
  private checkCopies(
    host: Host | undefined,
    parked: StoredRecord['turn'],
    turn: NonNullable<StoredRecord['turn']>,
  ): void {
    const by = this.deliveries.findIndex(
      ({ text, mode, host: at }) =>
        at === host && mode === 'interrupt' && turn.messageIds.includes(text),
    );
    if (by < this.sentAtBegin) {
      return;
    }
    const isAgain = (id: string): boolean =>
      parked?.sentAgain?.includes(id) === true ||
      this.deliveries.some(
        ({ text, host: at, mode }, position) =>
          text === id && at === host && (position >= by || STEERS.has(mode)),
      );
    const own = (parked?.messageIds ?? []).filter((id) => turn.messageIds.includes(id));
    // The input of the parked turn goes along with one that is new, and the others are part of it.
    if (own.length > 0 && !own.some(isAgain)) {
      this.problems.push(`${own.join()} was a copy that goes with its parked turn, and ran again`);
    }
  }

  /** A model call was offered the tools that its turn is to have, and nobody else's. */
  private checkOffered(
    host: string,
    texts: ReadonlyArray<string>,
    names: ReadonlyArray<string>,
  ): void {
    // Without a lease nothing says which run of a turn a call is of.
    if (!this.script.isVaried || this.script.storage === 'none') {
      return;
    }
    const turn = this.record()?.turn;
    if (!turn?.messageIds.every((id) => texts.includes(id))) {
      this.problems.push(`${texts.join()} asked the model with ${describe(turn)} on record`);
      return;
    }
    const problem = this.offers.check(
      host,
      turn.executionId,
      names.find((name) => name.startsWith(OF)),
    );
    if (problem) {
      this.problems.push(`${texts.join()} ${problem}`);
    }
  }

  /** A model call is made for the sender of the message that started its turn (`checkOptions`). */
  private checkSender(texts: ReadonlyArray<string>, line: string | null | undefined): void {
    const turn = this.record()?.turn;
    // The document of an open graph has no such line.
    if (this.script.hasGraph || !turn?.messageIds.every((id) => texts.includes(id))) {
      return;
    }
    const expected = senderLine(turn.resourceId);
    if (line !== expected) {
      this.problems.push(`${texts.join()} asked the model "${line}", not "${expected}"`);
    }
  }

  private optionsOf(text: string): MessageOptions | undefined {
    return this.sent.find((message) => message.text === text)?.options;
  }

  private resourceOf(text: string): string | undefined {
    return resourceIdOf(text, this.optionsOf(text));
  }

  /** Whether something told `host` to drop kept steers that can still count as it writes this. */
  private mayDropKept(
    host: Host,
    before: StoredRecord | undefined,
    after: StoredRecord | undefined,
  ): boolean {
    if (!before?.turn) {
      return host.isDropping || this.toldToDrop.includes(host);
    }
    const { executionId } = before.turn;
    const told = this.hosts.filter(
      (each) => each !== undefined && this.offers.mayDrop(each.name, executionId),
    );
    if (!before.turn.restart && !after?.turn?.restart) {
      this.toldBeforeRestart.set(executionId, told);
    }
    // A turn that an interrupt replaces leaves the record before the new one, which drops them, begins.
    // "The choice is made as the turn opens" (spec 23): a `restart` that another host stores after that
    // gives up the decision too late for it.
    const chosen = before.turn.restart ? (this.toldBeforeRestart.get(executionId) ?? []) : [];
    this.toldToDrop = after?.turn
      ? []
      : [
          ...told,
          ...chosen,
        ];
    return host.isDropping || told.includes(host);
  }

  /** `host` was told to drop kept steers, and took ones off the record that it was not sent. */
  private observeUnwanted(
    host: Host | undefined,
    before: StoredRecord | undefined,
    after: StoredRecord | undefined,
  ): void {
    if (!host || !this.mayDropKept(host, before, after)) {
      return;
    }
    const left = new Set([
      ...(after?.steers.map((steer) => steer.id) ?? []),
      ...(after?.turn?.messageIds ?? []),
    ]);
    for (const { id } of before?.steers ?? []) {
      const sent = this.sent.find((message) => message.text === id);
      const isSender = this.deliveries.some(
        (delivery, at) =>
          delivery.text === id &&
          delivery.host === host &&
          !delivery.isOver &&
          !this.wentWithTurnAfter(id, at),
      );
      if (sent && isSteer(sent) && !left.has(id) && !isSender) {
        this.unwanted.add(id);
      }
    }
  }

  /**
   * A turn that was given up can finish all the same: the host of the `interrupt` died, or waited
   * for it. What was sent again since is new, and has an answer coming besides this one.
   */
  private observeFinished({ sentAgain = [] }: NonNullable<StoredRecord['turn']>): void {
    for (const id of sentAgain) {
      this.unanswered.set(id, (this.unanswered.get(id) ?? 0) + 1);
    }
  }

  /** What the record holds is stored, and what a turn on it has is taken. */
  private observePlaces(host: Host | undefined, after: StoredRecord | undefined): void {
    for (const id of [
      ...(after?.steers.map((steer) => steer.id) ?? []),
      ...(after?.turn?.messageIds ?? []),
    ]) {
      this.stored.add(id);
      // It has a place of its own again, from which it can be lost again.
      this.given.delete(id);
      this.unwanted.delete(id);
    }
    for (const id of after?.turn?.messageIds ?? []) {
      this.taken.add(id);
    }
    if (host && after?.turn && after.turn.parked === undefined) {
      for (const { id } of after.steers) {
        host.inHand.add(id);
      }
    }
  }

  /** `host` wrote `turn`: what it was asked to resume, or owed, is in it now. */
  private observeTurn(host: Host | undefined, turn: StoredRecord['turn']): void {
    if (!turn) {
      return;
    }
    this.turnHost = host;
    if (turn.restart) {
      this.decisions.restart(turn.executionId);
    }
    if (!turn.answerReady) {
      this.runHost = host;
    }
    for (const id of turn.messageIds) {
      if (this.owed.get(id) === host) {
        this.owed.delete(id);
      }
    }
  }

  /**
   * The turn was abandoned, or interrupted with its history kept.
   *
   * A person who abandons a turn, or interrupts it, gives up its messages, and each time one was
   * sent again before that. It ends with the turn on every host, though one that was still taking
   * it may run it. Nobody chose that for a turn that ended in any other way: what was sent again
   * is still owed.
   */
  private observeDropped(
    turn: NonNullable<StoredRecord['turn']>,
    after: StoredRecord | undefined,
    /** What was sent before `host` gave the turn up, when that is what it did. */
    copies: ReadonlySet<Delivery> | undefined,
  ): void {
    const texts = new Set(textsOf(after?.items ?? []));
    for (const id of turn.messageIds) {
      if (texts.has(id)) {
        this.unanswered.set(id, (this.unanswered.get(id) ?? 0) + 1);
        continue;
      }
      if (copies && this.endCopies(id, copies)) {
        this.forgetPlace(id);
        continue;
      }
      this.give(id);
    }
  }

  /** The turn that had this message is rightly gone, and the message with it, unless a host has it again. */
  private give(id: string): void {
    const holder = this.owed.get(id);
    if (!holder || holder.isDead) {
      this.given.add(id);
      return;
    }
    // Only that host has it now, until it stores it.
    this.endDeliveries(id, holder);
    this.forgetPlace(id);
  }

  /** The message is new, and no turn has it yet. */
  private forgetPlace(id: string): void {
    this.owed.delete(id);
    this.taken.delete(id);
    if (!this.record()?.steers.some((steer) => steer.id === id)) {
      this.stored.delete(id);
    }
  }

  /** What is sent of the message from delivery `at` on is new, and no turn has begun with that. */
  private markNew(id: string, at: number): void {
    this.newSince.set(id, at);
    this.begunAnew.delete(id);
  }

  /** When a turn was first given up, and which deliveries of its messages began it. */
  private observeGivenUp(
    host: Host | undefined,
    before: StoredRecord | undefined,
    after: StoredRecord | undefined,
  ): void {
    const turn = after?.turn;
    if (!turn) {
      return;
    }
    if (!turn.sentAgain) {
      // One of its messages that came again has begun it again: it is given up no longer.
      this.givenUpAt.delete(turn.executionId);
    } else if (!this.givenUpAt.has(turn.executionId)) {
      this.givenUpAt.set(turn.executionId, this.deliveries.length);
    }
    this.sentAgainOf.set(turn.executionId, new Set(turn.sentAgain));
    for (const id of turn.messageIds) {
      if (turn.sentAgain?.includes(id) && !before?.turn?.sentAgain?.includes(id)) {
        this.markNew(id, this.sendingOf(id, host));
      }
    }
    if (turn.executionId === before?.turn?.executionId) {
      return;
    }
    for (const delivery of this.deliveries) {
      if (delivery.host === host && turn.messageIds.includes(delivery.text)) {
        delivery.isBegun = true;
      }
    }
  }

  /**
   * The deliveries that go with `turn` when `host` ends it because a person abandoned or interrupted
   * it. Undefined when nobody did. Those of an interrupt were made before the turn was marked, or,
   * when it began too late for that, by any way but to `host` since the interrupt was sent there.
   */
  private goingWith(
    turn: NonNullable<StoredRecord['turn']>,
    host: Host | undefined,
  ): ReadonlySet<Delivery> | undefined {
    if (turn.stuck !== undefined && host !== undefined && host.abandons > 0) {
      return new Set(this.deliveries);
    }
    const by = this.interruptOf(host, turn);
    if (by === -1) {
      return undefined;
    }
    const count = this.givenUpAt.get(turn.executionId);
    return new Set(
      this.deliveries.filter((delivery, at) =>
        count === undefined ? at <= by || delivery.host !== host : at < count,
      ),
    );
  }

  /**
   * It is certain that `host` gave `turn` up: a person abandoned it, or an interrupt came since it
   * began. One that was sent before can still have nothing to do with its end.
   */
  private isGivenUp(turn: NonNullable<StoredRecord['turn']>, host: Host | undefined): boolean {
    return (
      (turn.stuck !== undefined && host !== undefined && host.abandons > 0) ||
      this.givenUpAt.has(turn.executionId) ||
      this.interruptOf(host, turn, this.sentAtBegin) !== -1
    );
  }

  /**
   * Which delivery, from the one `from`, is the `interrupt` that `host` has and is to replace `turn`,
   * or -1. Of two that wait the later one goes ahead (spec 23a § New or a copy), and one that a
   * later one stopped as its turn opened replaces nothing.
   */
  private interruptOf(
    host: Host | undefined,
    turn: NonNullable<StoredRecord['turn']>,
    from = 0,
  ): number {
    return this.deliveries.findLastIndex(
      (delivery, at) =>
        at >= from &&
        delivery.host === host &&
        delivery.mode === 'interrupt' &&
        !delivery.isBegun &&
        !delivery.isStoppedOpening &&
        !delivery.isOver &&
        delivery.steers !== turn.executionId &&
        (!turn.messageIds.includes(delivery.text) || turn.sentAgain?.includes(delivery.text)),
    );
  }

  /**
   * The `copies` of `text` went with the turn that was given up. Returns whether it was sent again
   * since, to a host that still has it: that one is new, and owed.
   */
  private endCopies(text: string, copies: ReadonlySet<Delivery>): boolean {
    for (const delivery of copies) {
      delivery.isOver ||= delivery.text === text;
    }
    this.owed.delete(text);
    return this.deliveries.some(
      (delivery) => delivery.text === text && !delivery.isOver && !delivery.host.isDead,
    );
  }

  /** The hosts that `text` was sent to, but for `holder`, have it no more. */
  private endDeliveries(text: string, holder?: Host): void {
    for (const delivery of this.deliveries) {
      if (delivery.text === text && delivery.host !== holder) {
        delivery.isOver = true;
      }
    }
  }

  /** A host at rest that left a message with its turn on record has done what it owed. */
  private settleOwed(): void {
    if (this.owed.size === 0) {
      return;
    }
    const inTurn = this.record()?.turn?.messageIds ?? [];
    for (const [id, host] of this.owed) {
      const isAccepted = this.deliveries.findLast(
        (delivery) => delivery.text === id && delivery.host === host,
      )?.isAccepted;
      const isAtRest =
        host.harness.getStatus(THREAD).kind === 'idle' && host.harness.getQueueSize(THREAD) === 0;
      if (isAccepted && isAtRest && inTurn.includes(id)) {
        this.owed.delete(id);
      }
    }
  }

  /**
   * Only an interrupt replaces a turn that waits (spec 23 § A message for a parked thread). A crashed
   * one that nobody decided about is given up (spec 23a § Sessions), and one that an interrupt has
   * marked is so already. What was kept behind the turn does not replace it: what came after that does.
   */
  private checkReplaced(
    turn: NonNullable<StoredRecord['turn']>,
    { steers }: StoredRecord,
    {
      host,
      by,
    }: {
      host: Host | undefined;
      by: ReadonlyArray<string>;
    },
  ): void {
    // Also one that came with a decision about a turn before this one, or that is kept as well.
    const isInterrupted = this.deliveries.some(
      (delivery) =>
        delivery.host === host &&
        delivery.mode === 'interrupt' &&
        delivery.steers === undefined &&
        by.includes(delivery.text) &&
        !turn.messageIds.includes(delivery.text),
    );
    if (turn.sentAgain || isInterrupted) {
      return;
    }
    const messages = this.sent.filter(
      ({ text }) => by.includes(text) && !steers.some(({ id }) => id === text),
    );
    if (messages.some(({ mode, decidedFor }) => mode === 'interrupt' && !decidedFor)) {
      return;
    }
    const isWaiting =
      turn.parked !== undefined || turn.stuck !== undefined || turn.answerReady === true;
    const wasDecided =
      turn.stopped === undefined &&
      messages.some(({ decidedFor }) => decidedFor === turn.executionId);
    if (isWaiting || wasDecided) {
      this.problems.push(`turn of ${turn.messageIds.join()} was replaced by ${by.join()}`);
    }
  }

  private checkEnd(): void {
    const record = this.record();
    if (record?.turn || record?.steers.length) {
      this.problems.push(
        `not settled: turn=${describe(record.turn)} steers=${record.steers.map((s) => s.id).join()}`,
      );
      return;
    }
    if (this.calls.size > 0) {
      this.problems.push(`${this.calls.size} call(s) of a live host never settled`);
    }
    const texts = textsOf(record?.items ?? []);
    for (const message of this.sent) {
      this.checkMessage(message, texts.filter((text) => text === message.text).length);
    }
    this.checkOrder(texts);
    this.decisions.checkEnd((executionId) => this.endedEarly.has(executionId));
  }

  /** Whoever waits at a host hears of the answers on record, and not that there is none. */
  private async checkTold(): Promise<void> {
    if (this.problems.length > 0) {
      return;
    }
    for (const host of this.hosts.filter((each) => each !== undefined)) {
      let isSettled = false;
      let refusal: string | undefined;
      host.harness.getAgentResponse(THREAD).then(
        () => {
          isSettled = true;
        },
        (error: unknown) => {
          isSettled = true;
          refusal = String(error);
        },
      );
      // A copy that still waits here is answered from the record after that.
      const isBusy = (): boolean =>
        !isSettled || this.pending.length > 0 || host.harness.getStatus(THREAD).kind !== 'idle';
      for (let at = 0; at < 80 && isBusy(); at++) {
        await this.step();
      }
      // What it tells reaches the driver a little later.
      await this.breathe(3);
      this.order.checkTold(host.name, refusal);
    }
  }

  /**
   * Nothing an execution stored outlives its thread, but for the flow of a turn whose host died
   * before the turn was on record (spec 23 § What a thread's forget deletes).
   */
  private async checkForgotten(): Promise<void> {
    if (this.problems.length > 0) {
      return;
    }
    const host = this.hostAt(0);
    let refusal: unknown = 'it never settled';
    let pending = false;
    const settle = (error?: unknown): void => {
      pending = false;
      refusal = error;
    };
    // A host can still be closing out, or a dead one hold the lease.
    for (let i = 0; i < 20 && refusal !== undefined; i++) {
      // A step budget is not a rejection. Keep driving the same call until it settles.
      if (!pending) {
        pending = true;
        refusal = 'it never settled';
        host.harness.forget(THREAD).then(() => settle(), settle);
      }
      for (let at = 0; at < 400 && pending; at++) {
        await this.step();
      }
      for (let at = 0; at < 20 && refusal !== undefined; at++) {
        await this.step();
      }
    }
    if (refusal !== undefined) {
      this.problems.push(`the thread was not forgotten: ${String(refusal)}`);
      return;
    }
    const left = [
      ...this.store.keys(),
    ].filter((key) => key.startsWith('execution:') && !this.isFlowOfNoTurn(key));
    if (left.length > 0) {
      this.problems.push(
        `forgotten, but left: ${left.map((key) => key.split(':').slice(2).join(':')).join()}`,
      );
    }
  }

  private isFlowOfNoTurn(key: string): boolean {
    const [, executionId] = FLOW_KEY.exec(key) ?? [];
    return (
      executionId !== undefined &&
      !this.begun.has(executionId) &&
      this.writers.get(key)?.isDead === true
    );
  }

  private checkCount(message: Sent, count: number): void {
    const { text } = message;
    // A turn that was interrupted keeps its history, and its message, sent again, "runs as a new
    // turn, on the history the thread has by then" (spec 23a § After a turn has ended).
    const allowed = this.again.has(text)
      ? 1 + (this.unanswered.get(text) ?? 0) + this.timesNewSteer(text)
      : 1;
    if (count > allowed) {
      this.problems.push(`${text} was taken ${count} times`);
    }
  }

  /**
   * Whether the sending that is number `at` went with a turn that had the steer and ended without an
   * answer since: whoever sent it there was told. Sent again elsewhere, it is of that host alone.
   */
  private wentWithTurnAfter(text: string, at: number): boolean {
    return [
      ...this.runs,
    ].some(
      ([executionId, { input, applied }]) =>
        (this.endedEarly.get(executionId) ?? 0) > at && (input.has(text) || applied.has(text)),
    );
  }

  /** Whether it was sent before its turn was given up, which ended since, and its sender was told. */
  private wentGivenUp(delivery: Delivery): boolean {
    const at = this.deliveries.indexOf(delivery);
    return (
      delivery.isCancelled === true &&
      [
        ...this.runs,
      ].some(
        ([executionId, { input }]) =>
          input.has(delivery.text) &&
          this.endedEarly.has(executionId) &&
          at < (this.givenUpAt.get(executionId) ?? -1),
      )
    );
  }

  /** Whether the turn of a message that only `holders` had failed, and all that still can were told. */
  private failedWith(holders: ReadonlyArray<Delivery>): boolean {
    return (
      holders.some((delivery) => delivery.hasFailed) &&
      holders.every(({ hasFailed, host }) => hasFailed || host.isDead)
    );
  }

  /**
   * How many of the turns that applied the message as a steer ended without an answer, given up
   * before the message was sent again: it was new then (spec 23a § New or a copy). An `interrupt`
   * that waits at the host it was sent to gives the turn up for what comes there after it. "Between
   * hosts, the order is that in which storage takes their writes": the record names one that came after.
   */
  private timesNewSteer(text: string): number {
    const at = this.deliveries.findLastIndex((delivery) => delivery.text === text);
    const { isBehindInterrupt = false } = this.deliveries[at] ?? {};
    return [
      ...this.runs,
    ].filter(([executionId, { applied }]) => {
      const endedAt = this.endedEarly.get(executionId);
      const givenUpAt = this.givenUpAt.get(executionId) ?? endedAt;
      return (
        endedAt !== undefined &&
        applied.has(text) &&
        (at >= (givenUpAt ?? endedAt) ||
          isBehindInterrupt ||
          this.sentAgainOf.get(executionId)?.has(text) === true)
      );
    }).length;
  }

  private checkMessage(message: Sent, count: number): void {
    const { text, host, mode, state } = message;
    this.checkCount(message, count);
    if (count > 0 || state !== 'accepted' || this.given.has(text) || this.unwanted.has(text)) {
      return;
    }
    const holders = this.deliveries.filter(
      (delivery) => delivery.text === text && !delivery.isOver,
    );
    if (holders.every((delivery) => delivery.host.isDead) && !this.stored.has(text)) {
      return;
    }
    // Once another has replaced the failed turn, it runs when it is sent again (spec 23a § Sessions).
    if (this.failedWith(holders)) {
      return;
    }
    // "A copy: it wakes nothing, and is `dropped` with the turn" (spec 23a § New or a copy).
    const copies = holders.filter((delivery) => this.wentGivenUp(delivery));
    if (
      copies.length > 0 &&
      !this.stored.has(text) &&
      holders.every((each) => each.host.isDead || copies.includes(each))
    ) {
      return;
    }
    // Steers that such a turn had taken go with it, but not one sent again since.
    if (isSteer(message) && this.wentWithTurn(text, this.endedBefore.get(text))) {
      return;
    }
    this.problems.push(`${text} (${mode}, ${host.name}) was lost`);
  }

  /**
   * A turn that had the message ended early, and is none of `except`. The copies "of the steers it
   * had taken, are dropped with it" (spec 23a § After a turn has ended).
   */
  private wentWithTurn(text: string, except?: ReadonlySet<string>): boolean {
    return [
      ...this.runs,
    ].some(
      ([executionId, { input, applied }]) =>
        this.endedEarly.has(executionId) &&
        !except?.has(executionId) &&
        (input.has(text) || applied.has(text)),
    );
  }

  /** `host` had `texts` in the conversation of the turn on `record`. */
  private observeRun(
    record: StoredRecord | undefined,
    host: string | undefined,
    texts: ReadonlyArray<string>,
  ): void {
    if (!record?.turn || host === undefined) {
      return;
    }
    const { executionId, messageIds } = record.turn;
    const run = this.runs.get(executionId) ?? {
      input: new Set(),
      applied: new Set(),
    };
    this.runs.set(executionId, run);
    const before = new Set(textsOf(record.items));
    for (const id of messageIds) {
      run.input.add(id);
    }
    for (const text of texts) {
      if (!before.has(text) && !messageIds.includes(text)) {
        run.applied.add(text);
      }
    }
  }

  /**
   * "Messages keep the order they were sent in" (spec 08 § Sessions). A copy has the place of the
   * first one, and one sent since that was given up a place of its own (spec 23a § New or a copy).
   */
  private checkOrder(texts: ReadonlyArray<string>): void {
    const next = this.deliveries.filter(
      ({ text, mode, isOver }, at) =>
        mode === 'next-turn' &&
        !isOver &&
        at >= (this.newSince.get(text) ?? 0) &&
        // A new one can go with the host that has it: the conversation then holds only the old one.
        (!this.newSince.has(text) || this.begunAnew.has(text)) &&
        texts.includes(text),
    );
    // One that is new can be in the conversation from before as well.
    const ranAt = (text: string): number =>
      this.newSince.has(text) ? texts.lastIndexOf(text) : texts.indexOf(text);
    const placeOf = (text: string): number => next.findIndex((delivery) => delivery.text === text);
    for (const host of new Set(next.map((delivery) => delivery.host))) {
      const own = [
        ...new Set(next.flatMap((delivery) => (delivery.host === host ? delivery.text : []))),
      ];
      const isEarly = own.some((text, at) =>
        own.slice(0, at).some(
          (first) =>
            // Else another host was sent this one first, and can have kept it ahead of the other.
            placeOf(first) < placeOf(text) &&
            ranAt(text) < ranAt(first) &&
            !this.wentAheadElsewhere(text, first, host),
        ),
      );
      if (!isEarly) {
        continue;
      }
      this.problems.push(`${host.name}'s messages ran out of order: ${texts.join()}`);
    }
  }

  /** Which delivery of the message `host` is writing about, if there can be no doubt: else none is. */
  private sendingOf(text: string, host: Host | undefined): number {
    const isSending = (delivery: Delivery): boolean =>
      delivery.text === text && delivery.host === host && !delivery.isAccepted && !delivery.isOver;
    const at = this.deliveries.findIndex(isSending);
    return at === this.deliveries.findLastIndex(isSending) && at !== -1
      ? at
      : Number.POSITIVE_INFINITY;
  }

  /**
   * Another host had a copy of `text` of its own, and put that on record while `first`, which
   * `host` had been sent before it, was not there or was left waiting: it does not know that order.
   */
  private wentAheadElsewhere(text: string, first: string, host: Host): boolean {
    return this.deliveries.some(
      (delivery, at) =>
        delivery.text === text &&
        delivery.host !== host &&
        at >= (this.newSince.get(text) ?? 0) &&
        delivery.behind !== undefined &&
        !delivery.behind.has(first),
    );
  }

  /** `host` put copies of its own on record: with which messages ahead of them? */
  private observeOwnCopies(
    host: Host | undefined,
    before: StoredRecord | undefined,
    after: StoredRecord | undefined,
  ): void {
    const kept = (before?.steers ?? []).map(({ id }) => id);
    const steers = (after?.steers ?? []).map(({ id }) => id);
    const isBegin = after?.turn?.executionId !== before?.turn?.executionId;
    const starts = isBegin ? (after?.turn?.messageIds ?? []) : [];
    for (const delivery of this.deliveries) {
      const { text } = delivery;
      if (delivery.host !== host) {
        continue;
      }
      if (starts.includes(text)) {
        const ahead = kept.slice(0, Math.max(kept.indexOf(text), 0));
        // One that is kept, and runs with all that is ahead of it, is not run as this copy.
        if (!kept.includes(text) || ahead.some((id) => !starts.includes(id))) {
          delivery.behind = new Set(starts.slice(0, starts.indexOf(text)));
        }
        continue;
      }
      const ahead = new Set(steers.slice(0, Math.max(steers.indexOf(text), 0)));
      const passed = kept.slice(0, Math.max(kept.indexOf(text), 0)).filter((id) => !ahead.has(id));
      // Where another host's copy was kept, its own was sent first, and goes ahead of what came since.
      const goesAhead =
        passed.length > 0 && !passed.some((id) => !steers.includes(id) || delivery.known?.has(id));
      if (steers.includes(text) && (!kept.includes(text) || goesAhead)) {
        delivery.behind = ahead;
      }
    }
  }

  //#endregion

  //#region Hosts and actions

  private flowWith(tools: Tool[]): Step<ContextData, string, string> {
    if (this.script.hasGraph) {
      return workflow({
        id: 'flow',
        document: GRAPH,
        tools,
      });
    }
    const agent = callModel<ContextData, string, string>({
      id: 'agent',
      model: 'test/model',
      instructions: ({ resourceId }) => senderLine(resourceId),
      tools,
    });
    return this.script.isVaried ? flowFrom('agent', () => agent) : agent;
  }

  private open(index: number): Host {
    const name = `${'AB'[index]}${this.restarts++}`;
    let host: Host | undefined;
    const guarded = (toolName: string) =>
      tool({
        name: toolName,
        description: toolName,
        input: z.object({
          callId: z.string(),
        }),
        output: z.string(),
        needsApproval: true,
        execute: async ({ callId }) => {
          this.note(`${name}: runs tool ${callId}`);
          this.order.runTool(name, callId);
          if (host) {
            this.decisions.run(host, callId);
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
          return host?.isDead ? await never<string>() : toolName;
        },
      });
    const guardedTools = [
      guarded('a'),
      guarded('b'),
      ...(this.script.repeatsIds
        ? [
            tool({
              name: LOOK,
              description: LOOK,
              input: z.object({
                text: z.string(),
              }),
              output: z.string(),
              execute: async ({ text }) => lookArguments(text),
            }),
          ]
        : []),
    ];
    const harness = new AgentHarness({
      name: 'two-hosts',
      params: {},
      // A turn that brings tools of its own has no others that only a document names.
      tools: this.script.hasGraph ? guardedTools : undefined,
      agentGraph: this.flowWith(guardedTools),
      turnOptions: hasHook(this.script)
        ? () => ({
            tools: [
              namedTool(HOST_TOOL),
            ],
          })
        : undefined,
      callModelDefaults: {
        provider: 'openrouter',
        apiKey: 'sk-test',
        baseUrl: `http://${name}.test/api/v1`,
      },
      environment: {
        storage: {
          adapter: this.adapterOf(() => {
            if (!host) {
              throw new Error('The host reads storage before it is open.');
            }
            return host;
          }),
          lease: {
            holder: name,
            ttlMs: TTL_MS,
            waitMs: WAIT_MS,
          },
          park: {
            graceMs: this.script.graceMs,
            // What a host does elsewhere is told by the record, which the script looks at itself.
            taskPollMs: 1e12,
          },
        },
      },
    });
    host = {
      name,
      harness,
      abandons: 0,
      inHand: new Set(),
      isDropping: false,
      isDead: false,
    };
    this.hosts[index] = host;
    void this.observeEvents(host);
    return host;
  }

  /** `host` says that a turn started right before it says that it ended, when it never began. */
  private async observeEvents(host: Host): Promise<void> {
    let opening: ReadonlyArray<string> = [];
    let running: ReadonlyArray<string> = [];
    for await (const { type, data } of host.harness.getFullStream(THREAD)) {
      if (type.endsWith(':turn_started')) {
        opening = MessageIdsSchema.parse(data.messageIds);
        running = opening;
        this.running = running;
        continue;
      }
      if (type.endsWith(':turn_aborted')) {
        this.note(`${host.name}: says that ${running.join()} has no answer: ${data.reason}`);
        this.order.hear(host.name, running, true);
        // One that failed can go on yet: when a decision says so, or when a message of it comes again.
        const hasFailed = String(data.reason).includes('its turn failed');
        if (data.errorKind === 'cancelled' && !hasFailed) {
          this.order.tell(host.name, running, 'aborted');
          this.cancelDeliveries(host, running);
        }
        if (hasFailed) {
          // It can be the turn of another host, of which this one read on record.
          this.failDeliveries(host.name, running);
        }
        for (const delivery of this.deliveries) {
          if (delivery.host === host && opening.includes(delivery.text)) {
            delivery.isStoppedOpening = true;
          }
        }
      }
      if (type.endsWith(':turn_completed')) {
        this.order.tell(host.name, running, 'answered');
        this.order.hear(host.name, running);
      }
      if (type.endsWith(':turn_completed') || type.endsWith(':turn_aborted')) {
        this.earlier = new Set(this.asked);
      }
      if (type.endsWith(':inbox_injected')) {
        this.order.hear(host.name, MessageIdsSchema.parse(data.messageIds));
      }
      if (type.endsWith(':turn_replayed')) {
        const replayed = MessageIdsSchema.parse(data.messageIds);
        this.order.tell(host.name, replayed, 'answered');
        this.order.hear(host.name, replayed);
      }
      opening = [];
    }
  }

  private hostAt(index: number): Host {
    return this.hosts[index] ?? this.open(index);
  }

  private kill(index: number, lands: boolean): void {
    const host = this.hosts[index];
    if (!host) {
      return;
    }
    this.note(`${host.name}: dies`);
    const own = this.pending.filter((op) => op.host === host);
    host.isDead = true;
    this.hasDiedSinceTurn = true;
    for (const op of own) {
      this.pending.splice(this.pending.indexOf(op), 1);
    }
    if (lands) {
      own[Math.floor(this.random() * own.length)]?.land();
    }
    delete this.hosts[index];
  }

  private send(
    host: Host,
    mode: DeliveryMode,
    message: {
      decisions?: ReadonlyArray<DecisionItem | PathsItem>;
      decidedFor?: string;
      text?: string;
      options?: MessageOptions;
    },
  ): void {
    const { decisions = [], decidedFor, text, options = {} } = message;
    const sent: Sent | undefined =
      text === undefined
        ? undefined
        : {
            text,
            host,
            mode,
            decidedFor,
            decides: decisions.length > 0,
            options,
            state: 'waiting',
          };
    const delivery = sent && this.expectDelivery(sent);
    const input = [
      ...decisions,
      ...(text === undefined
        ? []
        : [
            userItem(text),
          ]),
    ];
    this.note(`${host.name}: sends ${mode} [${decisions.length} decisions, ${text ?? ''}]`);
    const isAbandon = decisions.some(
      (decision) => 'action' in decision && decision.action === 'abandon',
    );
    host.abandons += isAbandon ? 1 : 0;
    // Those of an abandon hold for the messages that run once the turn is gone.
    host.isDropping ||= options.keptSteers === 'drop' && (text !== undefined || isAbandon);
    if (text !== undefined) {
      host.inHand.add(text);
    }
    const from = text ?? `decision-${this.decided++}`;
    const decision =
      decidedFor === undefined
        ? undefined
        : {
            host: host.name,
            about: decidedFor,
            keys: keysOf(decisions),
            tool: toolNameOf(from, options),
            drops: options.keptSteers === 'drop',
          };
    const refuse = decision && this.offers.decide(decision);
    const accept = this.decisions.send(host.name, decisions);
    const call = host.harness
      .execute(input, {
        ...THREAD,
        ...withTool(from, options),
        deliveryMode: mode,
        ...(text === undefined
          ? {}
          : {
              messageId: text,
            }),
      })
      .then(
        () => {
          accept();
          if (sent && delivery) {
            sent.state = 'accepted';
            delivery.isAccepted = true;
          }
        },
        (error: unknown) => {
          this.note(`${host.name}: ${text ?? 'decisions'} refused: ${String(error)}`);
          refuse?.();
          if (sent) {
            sent.state = 'refused';
            if (delivery) {
              delivery.isOver = true;
            }
          }
        },
      )
      .finally(() => {
        host.abandons -= isAbandon ? 1 : 0;
      });
    this.track(host, call);
  }

  private expectDelivery(sent: Sent): Delivery {
    const { text, host, mode, decidedFor } = sent;
    const isRunningHere =
      this.runHost === host && host.harness.getStatus(THREAD).kind === 'generating';
    // An `interrupt` before it stops that turn already: it is taken as `next-item`, and goes in order.
    const isStopping = mode === 'interrupt' && this.hasInterrupt(host);
    const delivery: Delivery = {
      text,
      host,
      mode,
      steers: isRunningHere && !isStopping ? undefined : decidedFor,
    };
    this.sent.push(sent);
    this.expect(delivery);
    return delivery;
  }

  /** Whether an `interrupt` waits at `host` to stop the turn there. */
  private hasInterrupt(host: Host): boolean {
    return this.deliveries.some(
      (other) =>
        other.host === host &&
        other.mode === 'interrupt' &&
        other.steers === undefined &&
        !other.isBegun &&
        !other.isStoppedOpening &&
        !other.isOver,
    );
  }

  private expect(delivery: Delivery): void {
    delivery.isBehindInterrupt = this.hasInterrupt(delivery.host);
    delivery.known = new Set(this.record()?.steers.map(({ id }) => id));
    this.deliveries.push(delivery);
    const { text, mode, host, steers } = delivery;
    this.order.send(
      {
        text,
        host: host.name,
        mode: mode === 'interrupt' && steers !== undefined ? 'unsure' : mode,
      },
      this.record(),
    );
  }

  /** The turn on record has the message, and `host`, which is sent it again, is not the one with it. */
  private oweElsewhere(host: Host, text: string): void {
    const isClosingTurn = this.runHost === host && host.harness.getStatus(THREAD).kind !== 'idle';
    if (this.turnHost !== host && !isClosingTurn) {
      this.owed.set(text, host);
    }
  }

  private redeliver(host: Host, which: number): void {
    const turn = this.record()?.turn;
    const known = this.sent.filter(({ decides, state }) => !decides && state !== 'refused');
    // The sender of one that failed sends it again, also when a decision came with it.
    const own = (turn?.stopped ? this.sent : known).filter(({ text }) =>
      turn?.messageIds.includes(text),
    );
    const from = which === 0 && own.length > 0 ? own : known;
    const sent = from[Math.floor(which * from.length)];
    if (!sent) {
      return;
    }
    const { text, mode, options } = sent;
    const hasTurn = turn?.messageIds.includes(text) === true;
    this.again.add(text);
    this.endedBefore.set(text, new Set(this.endedEarly.keys()));
    this.takenOff?.ids.delete(text);
    this.forgetDropped(text);
    if (hasTurn) {
      this.oweElsewhere(host, text);
    }
    if (!hasTurn) {
      if (!this.record()?.steers.some(({ id }) => id === text)) {
        this.stored.delete(text);
      }
    }
    const delivery: Delivery = {
      text,
      host,
      mode,
    };
    this.expect(delivery);
    host.inHand.add(text);
    host.isDropping ||= options.keptSteers === 'drop';
    this.note(`${host.name}: is sent ${text} again (${mode})`);
    this.track(
      host,
      host.harness
        .execute(
          [
            userItem(text),
          ],
          {
            ...THREAD,
            ...withTool(text, options),
            deliveryMode: mode,
            messageId: text,
          },
        )
        .then(
          () => {
            sent.state = 'accepted';
            delivery.isAccepted = true;
          },
          (error: unknown) => {
            delivery.isOver = true;
            this.note(`${host.name}: ${text} again refused: ${String(error)}`);
          },
        ),
    );
  }

  /** What was sent of `text` before is not owed when it was dropped or given up: only the next one is. */
  private forgetDropped(text: string): void {
    const isDropped = this.unwanted.delete(text);
    if (isDropped) {
      this.stored.delete(text);
    }
    if (this.given.delete(text) || isDropped) {
      this.endDeliveries(text);
    }
  }

  /** Keep the call until it settles, or its host dies. */
  private track(host: Host, call: Promise<void>): void {
    this.calls.add(call);
    void call.then(() => this.calls.delete(call));
    this.owners.set(call, host);
  }
  private readonly owners = new Map<Promise<void>, Host>();

  private nextText(prefix: string): string {
    return `${prefix}-${this.sent.length}`;
  }

  private act(step: Action & Pick<ScriptStep, 'options'>): void {
    if (step.kind === 'stick') {
      this.stick(step.early);
      return;
    }
    if (step.kind === 'kill') {
      this.kill(step.host, step.lands);
      return;
    }
    const host = this.hostAt(step.host);
    if (step.kind === 'send') {
      this.send(host, step.mode, {
        text: this.nextText(step.asks ? 'ask' : 'say'),
        options: step.options,
      });
      return;
    }
    if (step.kind === 'redeliver') {
      this.redeliver(host, step.which);
      return;
    }
    if (step.kind === 'lose') {
      this.lose(host);
      return;
    }
    if (step.kind === 'add' || step.kind === 'close' || step.kind === 'path') {
      this.changeGraph(host, step);
      return;
    }
    if (step.kind === 'wake') {
      this.wake(host, step.routine, step.options);
      return;
    }
    if (step.kind === 'settle') {
      this.send(host, step.mode, {
        decisions: [
          {
            type: 'noetic:decision',
            action: step.action,
          },
        ],
        decidedFor: step.action === 'abandon' ? undefined : this.record()?.turn?.executionId,
        text: step.withText ? this.nextText('say') : undefined,
        options: step.options,
      });
      return;
    }
    this.decide(host, step);
  }

  /** `host` takes the turn off the record and calls its messages dropped, which nobody asked for. */
  private lose(host: Host): void {
    const { turn, ...record } = this.record() ?? {};
    this.note(`${host.name}: loses the turn of ${turn?.messageIds.join()}`);
    this.put(host, SESSION_KEY, {
      ...record,
      unanswered: turn?.messageIds.map((id) => ({
        id,
        status: 'dropped',
      })),
    });
  }

  private wake(host: Host, routine: boolean, options: MessageOptions = {}): void {
    this.note(`${host.name}: wakes`);
    const woken: {
      offer: string | undefined;
      isTaken?: boolean;
    } = {
      offer: toolNameOf(`wake-${this.woken}`, options),
    };
    const named = woken.offer === undefined ? undefined : withTool(`wake-${this.woken++}`, options);
    if (named) {
      this.offers.wake(host.name, woken);
      host.isDropping ||= options.keptSteers === 'drop';
    }
    this.track(
      host,
      host.harness
        .wake({
          ...(routine ? {} : THREAD),
          options: named,
        })
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          woken.isTaken = true;
        }),
    );
  }

  private decide(
    host: Host,
    {
      mode,
      withText,
      denies,
      onlyFirst,
      options,
    }: Pick<
      Extract<
        Action,
        {
          kind: 'decide';
        }
      >,
      'mode' | 'withText' | 'denies' | 'onlyFirst'
    > &
      Pick<ScriptStep, 'options'>,
  ): void {
    const turn = this.record()?.turn;
    const calls = this.storedOf(turn?.executionId ?? '', 'held', HeldSchema)
      .filter(([, hold]) => isOpen(hold))
      .slice(0, onlyFirst ? 1 : undefined);
    if (!turn || calls.length === 0) {
      return;
    }
    this.send(host, mode, {
      decisions: calls.map(([callId, { nonce }]) => ({
        type: 'noetic:decision',
        callId,
        questionId: nonce,
        action: denies ? 'deny' : 'allow',
      })),
      decidedFor: turn.executionId,
      text: withText ? this.nextText('say') : undefined,
      options,
    });
  }

  private changeGraph(host: Host, step: GraphChange & Pick<ScriptStep, 'options'>): void {
    const executionId = this.record()?.turn?.executionId;
    const [graph] = executionId ? this.storedOf(executionId, 'graph', GraphSchema) : [];
    if (!executionId || !graph) {
      return;
    }
    const decisions = this.graphDecisions(executionId, step);
    if (decisions.length === 0) {
      return;
    }
    this.send(host, 'next-turn', {
      decisions,
      decidedFor: executionId,
      text: step.kind === 'add' && step.withText ? this.nextText('say') : undefined,
      options: step.options,
    });
  }

  private graphDecisions(
    executionId: string,
    step: GraphChange,
  ): ReadonlyArray<DecisionItem | PathsItem> {
    if (step.kind === 'close') {
      return [
        {
          type: 'noetic:paths',
          parallel: 'tasks',
          close: true,
        },
      ];
    }
    if (step.kind === 'path') {
      return this.heldPaths(executionId).map((path) => ({
        type: 'noetic:decision',
        callId: path.callId,
        questionId: heldCallOf(frameworkCast(path)).questionId,
        ...(step.action === 'output'
          ? {
              output: 'given',
            }
          : {
              action: step.action,
            }),
      }));
    }
    if (!step.again || !this.lastAddition) {
      this.lastAddition = this.additionOf(step);
    }
    return [
      this.lastAddition,
    ];
  }

  /** The paths that failed and wait for a decision. A path that is told to run again does not fail then. */
  private heldPaths(executionId: string): StoredPath[] {
    const held = this.storedOf(executionId, 'path', PathSchema).filter(
      ([, { state }]) => state === 'held',
    );
    for (const [, { id }] of held) {
      this.failing.delete(`test/${id}`);
    }
    return held.map(([, path]) => path);
  }

  private additionOf({
    count,
    fails,
  }: Pick<
    Extract<
      GraphChange,
      {
        kind: 'add';
      }
    >,
    'count' | 'fails'
  >): PathsItem {
    const name = `p${this.added++}`;
    if (fails) {
      this.failing.add(`test/${name}`);
    }
    const node = (id: string, dependsOn?: string[]): WorkflowNode => ({
      kind: 'callModel',
      id,
      model: `test/${id}`,
      ...(dependsOn && {
        dependsOn,
      }),
    });
    return {
      type: 'noetic:paths',
      parallel: 'tasks',
      key: name,
      add: [
        node(name),
        ...(count === 2
          ? [
              node(`${name}b`, [
                name,
              ]),
            ]
          : []),
      ],
    };
  }

  /**
   * What the turn's record calls the decisions that a run has heard of. They leave it as the turn
   * gets stuck (spec 23: "A decision that no run has taken up when the turn comes to rest goes on
   * counting", and no other).
   */
  private heardDecisions(executionId: string): ReadonlySet<string | undefined> {
    const calls = this.storedOf(executionId, 'held', HeldSchema)
      .filter(([call]) => !this.isUnheard(executionId, call))
      .map(([, { answerId }]) => answerId);
    const paths = this.storedOf(executionId, 'path', PathSchema)
      .filter(([, { isNews }]) => !isNews)
      .map(([callId, { decided }]) => `path:${callId}:${decided?.argsHash}`);
    const changes = this.storedOf(executionId, 'graph', GraphSchema).flatMap(
      ([, { nonce, revision, heard, isNews }]) => [
        ...Array.from(
          {
            length: isNews ? heard : revision,
          },
          (_, i) => `graph:${nonce}@${i + 1}`,
        ),
        ...(isNews
          ? []
          : [
              `graph:${nonce}@closed`,
            ]),
      ],
    );
    return new Set([
      ...calls,
      ...paths,
      ...changes,
    ]);
  }

  /** A host, which can have died, holds the thread's lease. */
  private isLeased(): boolean {
    const lease = this.store.get(leaseKey('t'));
    return lease !== undefined && LeaseSchema.parse(JSON.parse(lease)).heldUntil > this.clock.now;
  }

  /** What a host on another flow version leaves of a turn it could not go on with. */
  private stick(early = false): void {
    const record = this.record();
    const isBusy = this.hosts.some(
      (host) => host && host.harness.getStatus(THREAD).kind !== 'idle',
    );
    // One told to run from the top forgets what it did before any of it runs, so nothing of it can
    // be found not to fit (spec 23 § Versions).
    if (!record?.turn || record.turn.restart || this.isLeased() || (isBusy && !early)) {
      return;
    }
    const {
      parked: _parked,
      answerReady: _ready,
      stopped: _stopped,
      decided,
      ...turn
    } = record.turn;
    const { executionId } = turn;
    const heard = this.heardDecisions(executionId);
    const stuckTurn = {
      ...turn,
      decided: decided?.filter(({ of }) => !heard.has(of) && !of.startsWith(SETTLED)),
      stuck: {
        path: 'x',
        from: 'v1',
        to: 'v2',
      },
    };
    this.offers.stick(stuckTurn);
    this.put(undefined, SESSION_KEY, {
      ...record,
      turn: stuckTurn,
    });
  }

  //#endregion

  //#region Running

  private async breathe(times: number): Promise<void> {
    for (let i = 0; i < times; i++) {
      await new Promise<void>((resolve) => {
        this.immediate(() => resolve());
      });
    }
  }

  /** Land one operation, or let time pass when nobody is waiting for storage. */
  private async step(): Promise<void> {
    await this.breathe(1);
    this.settleOwed();
    if (this.pending.length === 0) {
      await this.breathe(3);
    }
    // Reading either body takes real time. Don't advance leases or spend step budgets on it.
    while (this.serving > 0) {
      await this.breathe(1);
    }
    if (this.pending.length === 0) {
      this.clock.advance(1e3);
      return;
    }
    const { slowHost } = this.script;
    const slow = slowHost === undefined ? undefined : this.hosts[slowHost];
    const quick = this.pending.filter((op) => op.host !== slow);
    const ready = quick.length > 0 ? quick : this.pending;
    const op = ready[Math.floor(this.random() * ready.length)];
    if (op) {
      this.pending.splice(this.pending.indexOf(op), 1);
      op.land();
    }
  }

  private isQuiet(): boolean {
    const record = this.record();
    return !record?.turn && !record?.steers.length && this.isAtRest();
  }

  /** Nothing is under way on any host. */
  private isAtRest(): boolean {
    return (
      this.pending.length === 0 &&
      this.calls.size === 0 &&
      this.hosts.every(
        (host) =>
          !host ||
          (host.harness.getStatus(THREAD).kind === 'idle' &&
            host.harness.getQueueSize(THREAD) === 0),
      )
    );
  }

  /** The kept messages that no turn is on record for, with nothing under way. */
  private keptAtRest(): string[] {
    const { turn, steers = [] } = this.record() ?? {};
    return !turn && this.isAtRest() ? steers.map(({ id }) => id) : [];
  }

  /**
   * The messages kept behind a turn that failed or was aborted, with nothing under way. The steers
   * that it had taken are its own, and wait for it to run again.
   */
  private keptBehindStopped(): string[] {
    const { turn, steers = [] } = this.record() ?? {};
    return turn?.stopped && this.isAtRest()
      ? steers.flatMap(({ id }) => (turn.takenSteers?.includes(id) ? [] : id))
      : [];
  }

  /**
   * The host that gave a turn up runs what was kept behind it, or the one it was sent to, unless one
   * died first. Without a lease it then waits for the next message (spec 23 § A message for a parked thread).
   */
  private checkKept(kept: ReadonlyArray<string>): void {
    for (const id of this.hasDiedSinceTurn ? [] : kept) {
      if (this.deliveries.some(({ text, host }) => text === id && !host.isDead)) {
        this.problems.push(`${id} was kept with no turn to follow`);
      }
    }
  }

  /** Nothing goes wrong from here on: answer what is asked and wake what is due, until all is done. */
  private async heal(): Promise<void> {
    this.isHealing = true;
    const host = this.hosts[0] ?? this.open(0);
    // Far more than any script needs: a turn with many calls to answer took more than 60.
    for (let round = 0; round < 200; round++) {
      // What the last operation brought about has not asked storage for anything yet.
      await this.breathe(3);
      this.dropDeadCalls();
      if (this.isQuiet()) {
        return;
      }
      const isDue = this.script.storage !== 'none' && !this.isLeased();
      const kept = this.keptAtRest();
      const behind = isDue ? this.keptBehindStopped() : [];
      this.checkKept(kept);
      if (this.record()?.turn?.stuck) {
        this.act({
          kind: 'settle',
          host: 0,
          mode: 'next-turn',
          withText: false,
          action: 'continue',
        });
      } else if (behind.length > 0) {
        // The wake below starts them. The failed turn's message comes again only after that.
        this.note(`${behind.join()} wait behind a turn that stopped`);
      } else if (this.record()?.turn?.stopped && this.isAtRest()) {
        // It failed: wakes leave it alone until its message comes again (spec 23 § Waking).
        this.redeliver(host, 0);
      } else if (kept.length > 0 && this.script.storage === 'none') {
        this.send(host, 'next-turn', {
          text: this.nextText('say'),
        });
      } else {
        this.decide(host, {
          mode: 'next-turn',
          withText: false,
          denies: false,
          onlyFirst: false,
        });
        // One at a time: a path that runs again is not cut short by the end of the graph.
        this.changeGraph(host, {
          kind: 'path',
          host: 0,
          action: 'allow',
        });
        this.changeGraph(host, {
          kind: 'close',
          host: 0,
        });
      }
      this.wake(host, true);
      for (let i = 0; i < 400 && !this.isQuiet(); i++) {
        await this.step();
      }
      // "With a lease ... any `wake()` starts them" (spec 23 § A message for a parked thread).
      const left = isDue ? this.keptAtRest().filter((id) => kept.includes(id)) : [];
      if (left.length > 0) {
        this.problems.push(`a wake did not start ${left.join()}, kept with no turn on record`);
        return;
      }
      const stillBehind = this.keptBehindStopped().filter((id) => behind.includes(id));
      if (stillBehind.length > 0) {
        this.problems.push(
          `a wake did not start ${stillBehind.join()}, kept behind a stopped turn`,
        );
        return;
      }
    }
  }

  private dropDeadCalls(): void {
    for (const [call, owner] of this.owners) {
      if (owner.isDead) {
        this.calls.delete(call);
      }
    }
  }

  private note(line: string): void {
    this.trace.push(`${this.clock.now - 1e12} ${this.isHealing ? '(end) ' : ''}${line}`);
  }

  private readonly fetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    this.serving += 1;
    try {
      const response = await this.serve(input, init);
      if (!response) {
        return never();
      }
      // Serve the complete simulated response before handing it to the SDK. In
      // particular a generation lookup can return headers long before its 404 body.
      return new Response(await response.arrayBuffer(), response);
    } finally {
      this.serving -= 1;
    }
  };

  /** Resolves to nothing for the request that gets no answer (`Script.hangsAt`). */
  private async serve(
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response | undefined> {
    const request = input instanceof Request ? input : new Request(String(input), init);
    if (request.method !== 'POST') {
      return new Response('{}', {
        status: 404,
      });
    }
    const body = RequestSchema.parse(await request.json());
    this.rounds += 1;
    const host = new URL(request.url).hostname.replace('.test', '').toUpperCase();
    const texts = textsOf(body.input);
    const names = body.tools?.map(({ name }) => name ?? '') ?? [];
    for (const { call_id: callId, output } of outputsOf(body.input)) {
      this.decisions.tell(callId, output, texts);
    }
    this.problems.push(
      ...[
        ...unpaired(body.input),
        ...loneReasoning(body.input),
      ].map((wrong) => `${host} told the model that ${wrong}`),
    );
    this.decisions.ask(this.rounds, texts);
    this.checkOffered(host, texts, names);
    this.checkSender(texts, body.instructions);
    this.observeRun(this.record(), host, texts);
    this.asked = texts;
    if (this.rounds === this.script.hangsAt) {
      this.note(`${host}: gets no answer from the model`);
      this.hanging = {
        host,
        executionId: this.record()?.turn?.executionId,
      };
      return undefined;
    }
    if (this.failing.has(body.model) || this.rounds === this.script.failsAt) {
      this.failDeliveries(host, this.ownOf(texts));
      return Response.json(
        {
          error: {
            message: 'bad',
            code: 400,
          },
        },
        {
          status: 400,
        },
      );
    }
    const output =
      (this.script.repeatsIds && lookAt(body.input, this.rounds)) ||
      reply(body.input, this.rounds, body.model);
    return new Response(
      fakeResponseStream({
        round: this.rounds,
        model: body.model,
        output: this.script.reasons
          ? output.flatMap((item) => [
              reasoningFor(item),
              item,
            ])
          : output,
        status: 'completed',
      }),
      {
        headers: {
          'content-type': 'text/event-stream',
          'x-generation-id': `gen-${this.rounds}`,
        },
      },
    );
  }

  /** Until the turn waits for a person and its host has let go of the thread. */
  private async untilRested(): Promise<void> {
    for (let i = 0; i < 1e3; i++) {
      if (this.record()?.turn?.parked && !this.isLeased()) {
        return;
      }
      await this.step();
    }
    this.problems.push('the turn never came to rest');
  }

  async run(): Promise<Outcome> {
    const unwatch = watchOpenings(this.order, () => this.record());
    const saved = {
      fetch: globalThis.fetch,
      warn: console.warn,
    };
    const restore = this.clock.install();
    Object.assign(globalThis, {
      fetch: this.fetch,
    });
    console.warn = () => {};
    try {
      for (const step of this.script.steps) {
        for (let i = 0; i < step.after; i++) {
          await this.step();
        }
        if (step.onceRested) {
          await this.untilRested();
        }
        this.act(step);
      }
      await this.heal();
      this.checkEnd();
      await this.checkTold();
      await this.checkForgotten();
    } finally {
      unwatch();
      restore();
      Object.assign(globalThis, {
        fetch: saved.fetch,
      });
      console.warn = saved.warn;
    }
    return {
      problems: this.problems,
      trace: this.trace,
    };
  }

  //#endregion
}

function isAnswered(call: unknown): boolean {
  return HeldSchema.safeParse(call).data?.resolution !== undefined;
}

/** Whether a decision on the path was stored that was not there `before`. */
function isDecidedAnew(before: unknown, after: unknown): boolean {
  const was = JSON.stringify(PathSchema.safeParse(before).data?.decided);
  const { decided } = PathSchema.parse(after);
  return decided !== undefined && JSON.stringify(decided) !== was;
}

/** Whether the message is for the turn that runs. An interrupt sent with a decision becomes one. */
const STEERS: ReadonlySet<DeliveryMode> = new Set([
  'between-rounds',
  'next-item',
]);

function isSteer({ mode, decides }: Sent): boolean {
  return mode === 'interrupt' ? decides : mode !== 'next-turn';
}

/** Half of the varied scripts have hosts that give no options of their own. */
function hasHook({ seed, isVaried }: Script): boolean {
  return isVaried === true && seed % 2 === 0;
}

/** What the tools that say whose options a turn has are called by. */
const OF = 'of_';
const HOST_TOOL = `${OF}host`;

function namedTool(name: string) {
  return tool({
    name,
    description: name,
    input: z.object({}),
    output: z.string(),
    execute: async () => name,
  });
}

/** Each message for a resource has one of its own, as if each came from another person. */
function resourceIdOf(id: string, options: MessageOptions | undefined): string | undefined {
  return options?.resourceId === undefined ? undefined : `${options.resourceId}-${id}`;
}

/** What tells the model whom a turn is for. */
function senderLine(resourceId: string | undefined): string {
  return `for ${resourceId ?? 'nobody'}`;
}

/** The tool that a message brings, when its options are for a resource. */
function toolNameOf(id: string, options: MessageOptions | undefined): string | undefined {
  return options?.resourceId === undefined ? undefined : `${OF}${id.replace('-', '_')}`;
}

function withTool(id: string, options: MessageOptions): ExecuteOptions {
  const name = toolNameOf(id, options);
  return name === undefined
    ? options
    : {
        ...options,
        resourceId: resourceIdOf(id, options),
        tools: [
          namedTool(name),
        ],
      };
}

function describe(turn: StoredRecord['turn']): string {
  if (!turn) {
    return 'none';
  }
  const marks = [
    'parked',
    'stuck',
    'stopped',
    'cut',
    'answerReady',
  ].filter((mark) => turn[mark] !== undefined);
  return `${turn.executionId.slice(-4)}(${turn.messageIds.join()}${marks.map((mark) => ` ${mark}`).join('')})`;
}

/** Its id is new each time: a sender that tries again builds the item again. */
function userItem(text: string): Item {
  return {
    id: `item-${crypto.randomUUID()}`,
    type: 'message',
    role: 'user',
    status: 'completed',
    content: [
      {
        type: 'input_text',
        text,
      },
    ],
  };
}

//#endregion

/** Runs a script to its end and says what went wrong. */
export function play(script: Script): Promise<Outcome> {
  return new World(script).run();
}

/** The script without the steps the failure does not need. */
export async function shrink(script: Script): Promise<Script> {
  let smallest = script;
  for (let i = smallest.steps.length - 1; i > 0; i--) {
    const steps = smallest.steps.filter((_, at) => at !== i);
    const candidate = {
      ...smallest,
      steps,
    };
    if ((await play(candidate)).problems.length > 0) {
      smallest = candidate;
    }
  }
  return smallest;
}
