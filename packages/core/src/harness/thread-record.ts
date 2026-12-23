/**
 * Durable sessions: what lets a new harness pick up a thread that `execute()` drove on
 * an earlier one. See `runtime/durable/session-store` for the stored shape.
 *
 * Storage is the only record. Nothing here is cached between calls: every turn reads
 * the thread's history and in-flight turn from the store, and every change is a
 * read-modify-write of the stored record, so a harness that served the last turn and
 * a harness built a moment ago behave the same.
 */

import type {
  Context,
  ExecuteInput,
  FlowRebuildFailure,
  Item,
  SessionUsage,
  StorageGuard,
  TokenUsage,
} from '@noetic-tools/types';
import { NoeticErrorImpl } from '@noetic-tools/types';
import { ContextImpl } from '../runtime/context-impl';
import { finishInvocation, isPeer, updateInvocation } from '../runtime/durable/invocations';
import { TURN_CUT_ABORT } from '../runtime/durable/parking';
import type { SessionRecord, SessionStore } from '../runtime/durable/session-store';
import type { LedgerFence } from '../runtime/durable/step-ledger';
import { uncancelledGuard } from '../runtime/durable/turn-lease';
import type { ParkResult, TurnUsage } from '../runtime/session-runner';
import type { QueuedMessage, TurnRestoreOptions } from './deps/runtime';
import { isSteer } from './deps/runtime';

//#region Types

/** A thread’s turn in flight, as its record stores it. */
export type StoredTurnRecord = NonNullable<Awaited<ReturnType<ThreadRecord['turn']>>>;

/** @internal The harness surface a thread record needs. */
export interface ThreadRecordHost {
  readonly store: SessionStore;
  /** The flow version this harness runs, when it names one. */
  readonly version?: string;
  restore(executionId: string, opts: TurnRestoreOptions): Promise<Context | null>;
  /**
   * Discard what a turn just taken off the record stored to resume from, and stop the
   * agents it left running. `fence` is the lease it was taken off under, if any.
   */
  dropExecution(executionId: string, fence: LedgerFence | undefined): Promise<void>;
  parseItems(raw: unknown[]): Item[];
  now(): number;
  /** Ids of the context layers this harness keeps durable state for. */
  layerIds?(): ReadonlyArray<string>;
}

/** The flow a turn begins on, as its record keeps it. */
export interface TurnFlowRecord {
  /** The version the turn runs under, when its flow has one. */
  readonly version: string | undefined;
  /** The hash of the source stored for the turn, when one is (spec 23 § Stored flows). */
  readonly stored: string | undefined;
  /** Set when the turn could not be put back on the flow it began under. */
  readonly rebuild?: FlowRebuildFailure;
}

/** How many finished turns a thread remembers, to answer a message delivered again. */
const MAX_DONE_TURNS = 20;

/** How a record write behaves. */
interface CommitOptions {
  /** Write only over a stored record: never create one. */
  onlyIfStored?: boolean;
  guard?: StorageGuard;
  skipRefusedGuard?: boolean;
}

/** How many times a compare-and-set write is tried against a record that keeps changing. */
const COMMIT_ATTEMPTS = 8;

const EMPTY_USAGE: SessionUsage = {
  inputTokens: 0,
  outputTokens: 0,
};

//#endregion

//#region ThreadRecord

/**
 * @internal
 * One thread's stored session. Turns call `history` → `resume` → `begin` → `end`; a
 * turn that throws never reaches `end`, so its record stays for a re-delivery of the
 * same messages to resume. Steers sent into a running turn are kept with `keepSteer`
 * until `end`. Operations run one at a time, in call order, so a read
 * never overtakes a write issued before it.
 */
export class ThreadRecord {
  private queue: Promise<unknown> = Promise.resolve();
  /** The lease the turn in flight runs under, when storage can compare-and-set. */
  private fence: LedgerFence | undefined;
  /** Kept steers this harness has seen. Another harness may keep more meanwhile. */
  private readonly seenSteers = new Set<string>();

  constructor(
    private readonly host: ThreadRecordHost,
    private readonly threadId: string,
  ) {}

  /**
   * Run the turn's own writes (`begin`, `end`) under `fence`: a harness that lost
   * the lease does not overwrite the record, and a write that fails stops the turn
   * (spec 23 § One writer per turn, § Fail-stop). `undefined` goes back to best-effort.
   */
  hold(fence: LedgerFence | undefined): void {
    this.fence = fence;
  }

  /** The lease term the stored record was last written at, when it was written under one. */
  term(): Promise<number | undefined> {
    return this.run(async () => (await this.load())?.term);
  }

  /** The history the thread's next turn builds on: what storage holds, or none. */
  history(): Promise<Item[]> {
    return this.run(async () => this.host.parseItems((await this.load())?.items ?? []));
  }

  /** Items the client sees when a completed delivery is retried. */
  responseHistory(): Promise<readonly Item[]> {
    return this.run(async () => {
      const saved = await this.load();
      return this.host.parseItems(saved?.responseItems ?? saved?.items ?? []);
    });
  }

  /** Replace the stored history (`seedSessionHistory`). */
  async seed(items: ReadonlyArray<Item>): Promise<void> {
    await this.run(() =>
      this.write((record) =>
        isPeer(record)
          ? undefined
          : {
              ...record,
              items: [
                ...items,
              ],
              responseItems: undefined,
            },
      ),
    );
  }

  /** Reserve an address for ordinary input before a concurrent peer can take it. */
  claimPlain(): Promise<boolean> {
    return this.run(() => this.commit((record) => (isPeer(record) ? undefined : record)));
  }

  /**
   * The context of the cut-off turn when any of its messages are re-delivered
   * together, with no other messages. An unrelated turn abandons its record:
   * dropped, its checkpoint cleared, and the new messages start a fresh turn.
   */
  resume(
    messageIds: ReadonlyArray<string>,
    opts: TurnRestoreOptions,
    {
      items = [],
      executionId,
    }: {
      items?: ReadonlyArray<Item>;
      executionId?: string;
    } = {},
  ): Promise<Context | undefined> {
    return this.run(async () => {
      const record = await this.load();
      const turn = record?.turn;
      if (!record || !turn || (executionId !== undefined && turn.executionId !== executionId)) {
        return undefined;
      }
      if (isSameDelivery(turn.messageIds, messageIds)) {
        const parse = (input: unknown[]) =>
          opts._itemSchemas?.parseMany(input) ?? this.host.parseItems(input);
        const input =
          turn.inputItems !== undefined
            ? parse(turn.inputItems)
            : messageIds.length === turn.messageIds.length && items.length > 0
              ? items
              : undefined;
        return (
          (await this.host.restore(turn.executionId, {
            ...opts,
            _baseline: input
              ? {
                  threadId: this.threadId,
                  resourceId: turn.resourceId,
                  namespaceInput: input,
                  responseItems: record.responseItems && [
                    ...parse(record.responseItems),
                    ...input,
                  ],
                  namespaceItems: Object.fromEntries(
                    Object.entries(record.namespaceItems ?? {}).map(([name, saved]) => [
                      name,
                      parse(saved),
                    ]),
                  ),
                  items: [
                    ...parse(record.items),
                    ...input,
                  ],
                }
              : null,
          })) ?? undefined
        );
      }
      if (executionId === undefined) {
        await this.dropTurn(turn.executionId, {
          fence: this.fence,
          taken: [],
        });
      }
      return undefined;
    });
  }

  /** The turn in flight, when `messageIds` re-deliver its messages: the turn `resume` picks up. */
  redelivered(messageIds: ReadonlyArray<string>): Promise<SessionRecord['turn']> {
    return this.run(async () => {
      const turn = (await this.load())?.turn;
      return turn && isSameDelivery(turn.messageIds, messageIds) ? turn : undefined;
    });
  }

  /** Forget the turn in flight and what it recorded: the host aborted a parked turn. */
  drop(executionId: string, fence?: LedgerFence): Promise<void> {
    return this.run(() =>
      this.dropTurn(executionId, {
        fence,
        parked: true,
        taken: [],
      }),
    );
  }

  /**
   * Remove the exact run whose durable cancellation the runner found on wake, and
   * the steers it had `taken`: they were for that run.
   */
  dropCancelledRun(executionId: string, taken: ReadonlyArray<string> = []): Promise<void> {
    const fence = this.fence;
    return this.run(() =>
      this.dropTurn(executionId, {
        fence,
        guard: fence?.writeGuard?.(executionId, true),
        taken,
      }),
    );
  }

  private async dropTurn(
    executionId: string,
    {
      fence,
      parked,
      guard,
      taken,
    }: {
      fence?: LedgerFence;
      parked?: boolean;
      guard?: StorageGuard;
      /** The run is given up, with these steers and those its record says it took. */
      taken?: ReadonlyArray<string>;
    },
  ): Promise<void> {
    await fence?.verify();
    let dropped = false;
    const change = (current: SessionRecord): SessionRecord | undefined => {
      const turn = current.turn;
      dropped = turn?.executionId === executionId && (!parked || turn.parked !== undefined);
      if (!dropped) {
        return undefined;
      }
      if (fence && (current.term ?? 0) > fence.term) {
        throw fence.lose(`the thread record was written at term ${current.term}`);
      }
      return {
        ...withoutTurn(current),
        ...(taken && {
          steers: steersWithout(current, taken),
        }),
        ...finishInvocation(current, 'withdrawn'),
        ...(fence && {
          term: fence.term,
        }),
      };
    };
    const write =
      fence || this.host.store.swapGuarded ? this.commit.bind(this) : this.write.bind(this);
    const saved = await write(change, {
      onlyIfStored: true,
      guard,
      skipRefusedGuard: true,
    });
    if (dropped && saved !== false) {
      await this.host.dropExecution(executionId, fence);
    }
  }

  /**
   * Keep a steer sent into the running turn, so a resumed turn still applies it.
   * Resolves whether storage took it.
   */
  async keepSteer(message: QueuedMessage): Promise<boolean> {
    if (!isSteer(message)) {
      return false;
    }
    this.seenSteers.add(message.id);
    return this.run(() =>
      this.write((record) =>
        withQueued(record, [
          message,
        ]),
      ),
    );
  }

  /**
   * Keep a message a parked turn has not taken yet, steer or not: with no process
   * holding the turn, storage is the only queue there is. An `interrupt` is never
   * kept; it replaces the turn.
   */
  async keepQueued(message: QueuedMessage, parked?: string): Promise<boolean> {
    if (message.deliveryMode === 'interrupt') {
      return false;
    }
    // Out of this harness's hands until a turn reads it back.
    this.seenSteers.delete(message.id);
    const keep = (record: SessionRecord): SessionRecord =>
      withQueued(record, [
        message,
      ]);
    if (parked !== undefined && this.host.store.swap && this.host.store.swapGuarded) {
      return this.run(() =>
        this.commit(
          (record) =>
            record.turn?.executionId === parked && record.turn.parked ? keep(record) : undefined,
          {
            guard: uncancelledGuard(this.threadId, parked),
            skipRefusedGuard: true,
          },
        ),
      );
    }
    await this.update(keep);
    return true;
  }

  /** The steers kept for the turn in flight, as queue messages. */
  steers(idle?: 'idle'): Promise<QueuedMessage[]> {
    return this.run(async () => {
      const record = await this.load();
      if (idle && (record?.turn || isPeer(record))) {
        return [];
      }
      const kept = record?.steers ?? [];
      for (const { id } of idle ? [] : kept) {
        this.seenSteers.add(id);
      }
      return kept.map((steer) => ({
        id: steer.id,
        input: this.parseInput(steer.input),
        deliveryMode: steer.deliveryMode,
        // Options carry live objects (layers, state) that storage cannot hold. The
        // harness the message was sent to still has them and puts them back.
        options:
          steer.resourceId === undefined
            ? {}
            : {
                resourceId: steer.resourceId,
              },
        enqueuedAt: steer.enqueuedAt,
      }));
    });
  }

  /**
   * Record the turn about to run on `ctx`, before any of it runs. Kept steers it
   * delivers as input stop being steers: re-delivering the turn re-sends them.
   * Kept steers named in `removed` are removed in the same write (`keptSteers: 'drop'`).
   */
  begin(
    ctx: Context,
    messageIds: ReadonlyArray<string>,
    flow: TurnFlowRecord,
    {
      removed = [],
      inputItems,
      resumeId,
      kept,
    }: {
      removed?: ReadonlyArray<string>;
      inputItems?: ReadonlyArray<Item>;
      resumeId?: string;
      kept?: true;
    } = {},
  ): Promise<void> {
    const peer = ctx instanceof ContextImpl && ctx.invocationId !== undefined;
    const guard = kept || peer ? this.fence?.writeGuard?.(ctx.id) : undefined;
    return this.updateHeld(
      ctx,
      (record) => {
        const refused = whyNotBegin(record, {
          peer,
          messageIds,
          kept,
          guarded: guard !== undefined,
          resumeId: this.host.store.swapGuarded ? resumeId : undefined,
        });
        if (refused !== undefined) {
          throw new NoeticErrorImpl({
            kind: 'cancelled',
            reason: refused,
          });
        }
        return {
          ...record,
          steers: record.steers?.filter(
            (steer) => !messageIds.includes(steer.id) && !removed.includes(steer.id),
          ),
          executions: withExecution(record.executions, ctx.id),
          ...this.withLayers(record),
          turn: begunTurn(record.turn, {
            ctx,
            messageIds,
            flow,
            inputItems,
          }),
        };
      },
      {
        mustWrite: removed.length > 0,
        guard,
        skipRefusedGuard: true,
      },
    );
  }

  /**
   * The turn on `ctx` stopped rather than redo a recorded effect under a newer flow
   * version. It stays, marked, until the host settles it.
   */
  stick(
    ctx: Context,
    stuck: {
      path: string;
      from: string;
      to: string;
    },
  ): Promise<void> {
    return this.update((record) =>
      record.turn?.executionId === ctx.id
        ? {
            ...record,
            turn: {
              ...record.turn,
              ...takenBy(ctx, record.turn),
              stuck,
            },
          }
        : record,
    );
  }

  /**
   * Settle a stuck turn. `continue` and `restart` clear the mark so the turn can
   * run; `continue` also lets its next run discard what no longer matches.
   * `abandon` forgets the turn. Resolves the turn it settled, or undefined when
   * the thread has no stuck turn.
   */
  settle(action: 'continue' | 'restart' | 'abandon'): Promise<SessionRecord['turn']> {
    return this.run(async () => {
      const turn = (await this.load())?.turn;
      if (!turn?.stuck) {
        return undefined;
      }
      const { stuck, stopped: _stopped, version: _version, ...rest } = turn;
      if (action === 'abandon') {
        return (await this.abandonStuck(turn.executionId)) ? turn : undefined;
      }
      await this.write((record) => ({
        ...record,
        turn: {
          ...rest,
          // The host's choice moves the turn onto this harness's flow.
          ...(this.host.version === undefined
            ? {}
            : {
                version: this.host.version,
              }),
          ...(action === 'continue'
            ? {
                accept: stuck.path,
              }
            : {}),
        },
      }));
      return turn;
    });
  }

  /** Drop the stuck turn, unless another host settled it first. Call only from inside `run`. */
  private async abandonStuck(executionId: string): Promise<boolean> {
    let stuck = true;
    await this.write((record) => {
      stuck = record.turn?.executionId === executionId && record.turn.stuck !== undefined;
      return stuck
        ? {
            ...withoutTurn(record),
            ...finishInvocation(record, 'withdrawn'),
            steers: steersWithout(record, []),
          }
        : undefined;
    });
    return stuck;
  }

  /**
   * The turn on `ctx` parked: keep its record, marked with when to wake it. Its
   * checkpoint and ledger stay, since they are what the woken turn resumes from.
   */
  park(
    ctx: Context,
    {
      until,
      queued,
      isAnswered,
    }: {
      until: number | undefined;
      queued: readonly QueuedMessage[];
      /** An answer landed that the turn has not acted on: a routine wake is to resume it. */
      isAnswered: boolean;
    },
  ): Promise<void> {
    for (const { id } of queued) {
      this.seenSteers.delete(id);
    }
    return this.updateHeld(
      ctx,
      (record) => {
        if (record.turn?.executionId !== ctx.id) {
          throw new NoeticErrorImpl({
            kind: 'cancelled',
            reason: 'The stored turn ended before it could park.',
          });
        }
        return {
          ...withQueued(record, queued),
          ...updateInvocation(record, usageOf(ctx)),
          turn: {
            ...withoutCut(record.turn),
            ...takenBy(ctx, record.turn),
            ...(isAnswered
              ? {
                  answerReady: true,
                }
              : {}),
            parked:
              until === undefined
                ? {}
                : {
                    until,
                  },
          },
        };
      },
      {
        guard: this.fence?.writeGuard?.(ctx.id),
        skipRefusedGuard: true,
      },
    );
  }

  /**
   * The turn on `ctx` was cut (spec 23 § Cut turns): keep its record, marked with how
   * often and when. Best-effort under the lease. The harness keeps a mark in
   * memory too, in case storage refuses this write.
   */
  cut(
    ctx: Context,
    cut: {
      reason: string;
      count: number;
      at: number;
    },
  ): Promise<void> {
    return this.markHeld(ctx, (record) =>
      record.turn?.executionId === ctx.id
        ? {
            ...record,
            ...updateInvocation(record, usageOf(ctx)),
            turn: {
              ...record.turn,
              ...takenBy(ctx, record.turn),
              cut,
            },
          }
        : record,
    );
  }

  /**
   * The turn on `ctx` ended here without finishing. Best-effort: a turn whose mark
   * does not land is simply taken for one that was cut off.
   */
  stop(ctx: Context, reason: string, at: number): Promise<void> {
    return this.markHeld(ctx, (record) =>
      record.turn?.executionId === ctx.id
        ? {
            ...record,
            turn: {
              ...withoutCut(record.turn),
              ...takenBy(ctx, record.turn),
              stopped: {
                at,
                reason,
              },
            },
          }
        : record,
    );
  }

  /**
   * The answer a finished turn gave to the message `messageId`, when one of the
   * thread's recent turns delivered it.
   */
  answerFor(messageId: string): Promise<string | undefined> {
    return this.answersFor([
      messageId,
    ]).then((answers) => answers.get(messageId));
  }

  answersFor(ids: readonly string[]): Promise<Map<string, string>> {
    return this.run(async () => {
      const done = (await this.load())?.done ?? [];
      const answers = new Map<string, string>();
      for (const id of ids) {
        const turn = done.findLast((row) => row.messageIds.includes(id));
        if (turn) {
          answers.set(id, turn.text);
        }
      }
      return answers;
    });
  }

  dropKept(ids: ReadonlySet<string>): Promise<boolean> {
    const guard = this.fence?.writeGuard?.();
    if (!guard) {
      return Promise.resolve(false);
    }
    return this.run(() =>
      this.commit(
        (record) =>
          record.turn
            ? undefined
            : {
                ...record,
                steers: record.steers?.filter((message) => !ids.has(message.id)),
              },
        {
          onlyIfStored: true,
          guard,
          skipRefusedGuard: true,
        },
      ),
    );
  }

  /** A resumed park may have completed while its former runner was still publishing. */
  parkResult(executionId: string): Promise<ParkResult> {
    return this.run(async () => {
      const record = await this.load();
      if (record?.turn?.executionId === executionId) {
        return {
          kind: record.turn.stopped && !record.turn.parked ? 'failed' : 'waiting',
        };
      }
      const done = record?.done?.findLast((row) => row.executionId === executionId);
      const receipt = record?.invocations?.findLast((row) => row.executionId === executionId);
      if (receipt?.status === 'failed') {
        return {
          kind: 'failed',
        };
      }
      const text = done?.text ?? (receipt?.status === 'completed' ? receipt.text : undefined);
      return text === undefined
        ? {
            kind: 'cancelled',
          }
        : {
            kind: 'completed',
            text,
          };
    });
  }

  /** The executions of every turn the thread began, oldest first, the one in flight last. */
  executions(): Promise<string[]> {
    return this.run(async () => executionsOf(await this.load()));
  }

  /** The stored record, read after every write issued before it. */
  stored(): Promise<SessionRecord | undefined> {
    return this.run(() => this.load());
  }

  /** The turn in flight, cut off or parked, when one is recorded. */
  turn(): Promise<SessionRecord['turn']> {
    return this.run(async () => (await this.load())?.turn);
  }

  /**
   * The turn on `ctx` finished: store the history it left and drop its checkpoint.
   * Only steers still queued are kept; the rest were applied or dropped. So is one
   * a replaced harness kept meanwhile, which this one never saw.
   */
  async end(
    ctx: Context,
    {
      history,
      queuedIds,
      answer,
    }: {
      history: ReadonlyArray<Item>;
      queuedIds: ReadonlyArray<string>;
      answer?: string;
    },
  ): Promise<void> {
    const peer = ctx instanceof ContextImpl && ctx.invocationId !== undefined;
    const namespaceItems = namedItemsOf(ctx);
    const { fence } = this;
    const guard =
      peer || namespaceItems
        ? this.fence?.writeGuard?.(ctx.id, answer === undefined && ctx.aborted)
        : undefined;
    try {
      await this.updateHeld(
        ctx,
        (record) => {
          if (peer && record.turn?.executionId !== ctx.id) {
            throw (
              this.fence?.lose('another turn replaced this invocation') ??
              new Error('The invocation ended.')
            );
          }
          const completedAt = this.host.now();
          return {
            ...withoutTurn(record),
            ...finishInvocation(record, answer === undefined ? 'withdrawn' : 'completed', {
              ...(answer === undefined
                ? {}
                : {
                    text: answer,
                    completedAt,
                  }),
              ...usageOf(ctx),
            }),
            ...this.withLayers(record),
            ...(ctx instanceof ContextImpl && {
              responseItems: ctx.responseHistory(),
            }),
            ...(namespaceItems && {
              namespaceItems,
            }),
            steers: record.steers?.filter(
              ({ id }) => queuedIds.includes(id) || !this.seenSteers.has(id),
            ),
            items: [
              ...history,
            ],
            // The receipt and the end of the turn must land together. Until then
            // duplicate delivery must still be able to replay this turn's ledger.
            ...withReceipt(record, ctx.id, answer),
          };
        },
        {
          mustWrite: true,
          guard,
          skipRefusedGuard: true,
        },
      );
    } catch (error) {
      // Storage may have committed the compare-and-set before its reply was lost.
      const stored = await this.stored().catch(() => undefined);
      const landed =
        isFailedWrite(error) && answer !== undefined && savedAnswer(stored, ctx.id, answer);
      if (!landed) {
        throw error;
      }
    }
    if (ctx instanceof ContextImpl) {
      await ctx.ledger?.dropPaths();
    }
    // History and the receipt are already committed. A failed cleanup cannot
    // turn that answer into a cut. The execution is still listed for forget().
    // An interrupted turn, or a path that lost a race, may have left agents running that
    // it had not got back to: they are stopped.
    await this.host.dropExecution(ctx.id, fence).catch((error: unknown) => {
      console.warn(`[noetic] could not clear the finished turn '${ctx.id}':`, error);
    });
  }

  /** Publish a resolved hold to routine wake, even if the last process is gone. */
  readyAfterAnswer(executionId: string): Promise<void> {
    return this.run(async () => {
      await this.commit(
        (record) =>
          record.turn?.executionId === executionId
            ? {
                ...record,
                turn: {
                  ...record.turn,
                  answerReady: true,
                },
              }
            : record,
        {
          onlyIfStored: true,
        },
      );
    });
  }

  /** Store a terminal failure without copying the handler's private error into its receipt. */
  rejectInvocation(
    executionId: string,
    failure: string | undefined,
    owns: () => boolean,
  ): Promise<boolean> {
    const guard = this.fence?.writeGuard?.(executionId);
    if (!guard) {
      return Promise.resolve(false);
    }
    return this.run(() =>
      this.commit(
        (record) =>
          record.turn?.executionId === executionId && record.turn.invocationId
            ? {
                ...withoutTurn(record),
                ...finishInvocation(record, 'failed', {
                  failure,
                }),
              }
            : undefined,
        {
          onlyIfStored: true,
          guard: {
            ...guard,
            check: (stored) => owns() && guard.check(stored),
          },
          skipRefusedGuard: true,
        },
      ),
    );
  }

  /**
   * Store a terminal failure. Only the error's kind or code goes into the receipt: its
   * message is the handler's own and may be private.
   */
  async endFailedInvocation(ctx: Context, failure: string | undefined): Promise<boolean> {
    const turn = await this.turn();
    if (!turn?.invocationId || turn.executionId !== ctx.id) {
      return false;
    }
    // A cut aborts the turn too, but nobody withdrew it.
    const withdrawn = ctx.aborted && ctx.abortReason !== TURN_CUT_ABORT;
    await this.updateHeld(
      ctx,
      (record) =>
        record.turn?.executionId === ctx.id
          ? {
              ...withoutTurn(record),
              ...finishInvocation(record, withdrawn ? 'withdrawn' : 'failed', {
                ...usageOf(ctx),
                ...(withdrawn
                  ? {}
                  : {
                      failure,
                    }),
              }),
            }
          : record,
      {
        mustWrite: true,
        guard: this.fence?.writeGuard?.(ctx.id, withdrawn),
        skipRefusedGuard: true,
      },
    );
    await this.host.dropExecution(ctx.id, this.fence).catch(() => undefined);
    return true;
  }

  /** Add one turn's spend to the stored totals, and return the totals now stored. */
  addUsage(spent: TurnUsage): Promise<SessionUsage> {
    return this.run(async () => {
      const usage = addUsage((await this.load())?.usage ?? EMPTY_USAGE, spent);
      // A record a forget deleted meanwhile stays deleted: a late bill does not bring it back.
      await this.write(
        (record) => ({
          ...record,
          usage,
        }),
        {
          onlyIfStored: true,
        },
      );
      return usage;
    });
  }

  /** The stored totals. */
  usage(): Promise<SessionUsage> {
    return this.run(async () => (await this.load())?.usage ?? EMPTY_USAGE);
  }

  private async update(change: (record: SessionRecord) => SessionRecord): Promise<void> {
    await this.run(() => this.write(change));
  }

  /**
   * A write the turn itself makes. Under a lease it carries the lease's term and is
   * refused when the record already holds a higher one — another harness took the
   * turn, whatever this one's clock says — and a write that fails throws instead of
   * being logged (spec 23 § One writer per turn, § Fail-stop). A caller that
   * reports a removal also needs the write to succeed without a lease.
   */
  private updateHeld(
    ctx: Context,
    change: (record: SessionRecord) => SessionRecord,
    opts?: CommitOptions & {
      mustWrite?: boolean;
    },
  ): Promise<void> {
    const fence = this.fence;
    if (!fence && !opts?.mustWrite) {
      return this.update(change);
    }
    return this.run(async () => {
      try {
        await fence?.verify();
        const saved = await this.commit((record) => {
          if (!fence) {
            return change(record);
          }
          if ((record.term ?? 0) > fence.term) {
            throw fence.lose(`the thread record was written at term ${record.term}`);
          }
          return {
            ...change(record),
            term: fence.term,
          };
        }, opts);
        if (!saved && opts?.guard && opts.skipRefusedGuard) {
          if (!(await this.host.store.allows(uncancelledGuard(this.threadId, ctx.id)))) {
            throw new NoeticErrorImpl({
              kind: 'cancelled',
              reason: 'The turn was cancelled before it could be saved.',
            });
          }
          throw (
            fence?.lose('the lease changed before the turn could be saved') ??
            new Error('The turn write was refused.')
          );
        }
      } catch (error) {
        if (error instanceof NoeticErrorImpl) {
          throw error;
        }
        throw new NoeticErrorImpl({
          kind: 'ledger_write_failed',
          executionId: ctx.id,
          path: `session:${this.threadId}`,
          cause: error instanceof Error ? error : new Error(String(error)),
        });
      }
    });
  }

  /** A cut or stop can be picked up again if its mark cannot be saved. */
  private markHeld(ctx: Context, change: (record: SessionRecord) => SessionRecord): Promise<void> {
    return this.updateHeld(ctx, change).catch((error: unknown) => {
      console.warn(`[noetic] could not mark turn '${ctx.id}':`, error);
    });
  }

  /**
   * Read-modify-write the stored record, best-effort. Resolves whether it was
   * written. Call only from inside `run`.
   */
  private async write(
    change: (record: SessionRecord) => SessionRecord | undefined,
    opts?: CommitOptions,
  ): Promise<boolean> {
    try {
      return await this.commit(change, opts);
    } catch (error) {
      // Same rule as checkpoints: losing the record costs resumability, not the turn.
      console.warn(
        `AgentHarness: failed to persist session "${this.threadId}":`,
        error instanceof Error ? error.message : String(error),
      );
      return false;
    }
  }

  /**
   * Apply `change` to what storage holds now. On storage that can compare-and-set
   * the write lands only if nothing else wrote meanwhile, and is tried again on what
   * the other writer left, so two harnesses never overwrite each other's fields.
   */
  private async commit(
    change: (record: SessionRecord) => SessionRecord | undefined,
    opts?: CommitOptions,
  ): Promise<boolean> {
    const store = this.host.store;
    for (let attempt = 0; attempt < COMMIT_ATTEMPTS; attempt += 1) {
      const stored = await store.read(this.threadId);
      if (opts?.onlyIfStored && stored.raw === null) {
        return false;
      }
      const next = change(
        stored.record ?? {
          items: [],
        },
      );
      if (!next) {
        return false;
      }
      if (!store.swap) {
        await store.save(this.threadId, next);
        return true;
      }
      const guard = opts?.guard;
      const saved = guard
        ? await store.swapGuarded?.({
            key: this.threadId,
            prev: stored.raw,
            next,
            guard,
          })
        : await store.swap(this.threadId, stored.raw, next);
      if (saved) {
        return true;
      }
      if (guard && opts?.skipRefusedGuard && !(await store.allows(guard))) {
        return false;
      }
    }
    throw new Error(`session "${this.threadId}" kept changing while it was being written`);
  }

  private parseInput(input: unknown): ExecuteInput {
    if (typeof input === 'string') {
      return input;
    }
    return this.host.parseItems(
      Array.isArray(input)
        ? input
        : [
            input,
          ],
    );
  }

  /** `layers` with the ids of the layers this harness keeps durable state for, when it has any new ones. */
  private withLayers(record: SessionRecord): Pick<SessionRecord, 'layers'> {
    const known = this.host.layerIds?.() ?? [];
    const layers = new Set(record.layers);
    for (const id of known) {
      layers.add(id);
    }
    return layers.size === 0
      ? {}
      : {
          layers: [
            ...layers,
          ],
        };
  }

  private load(): Promise<SessionRecord | undefined> {
    return this.host.store.load(this.threadId);
  }

  private run<T>(op: () => Promise<T>): Promise<T> {
    const next = this.queue.then(op);
    this.queue = next.catch(() => {});
    return next;
  }
}

function keepsDelivery(record: SessionRecord, ids: readonly string[]): boolean {
  return !record.turn && ids.every((id) => record.steers?.some((message) => message.id === id));
}

function savedAnswer(
  record: SessionRecord | undefined,
  executionId: string,
  text: string,
): boolean {
  if (record?.turn?.executionId === executionId) {
    return false;
  }
  return Boolean(
    record?.done?.some((done) => done.executionId === executionId && done.text === text) ||
      record?.invocations?.some(
        (row) => row.executionId === executionId && row.status === 'completed' && row.text === text,
      ),
  );
}

function isFailedWrite(error: unknown): boolean {
  return error instanceof NoeticErrorImpl && error.noeticError.kind === 'ledger_write_failed';
}

/** What `ctx` holds in each named context, or undefined when it holds nothing in any. */
function namedItemsOf(ctx: Context): ReturnType<ContextImpl['namespaceItems']> | undefined {
  const items = ctx instanceof ContextImpl ? ctx.namespaceItems() : {};
  return Object.keys(items).length > 0 ? items : undefined;
}

/** The finished turns `record` remembers, with the one on `executionId` when it answered a message. */
function withReceipt(
  record: SessionRecord,
  executionId: string,
  answer: string | undefined,
): Pick<SessionRecord, 'done'> {
  const { turn } = record;
  if (answer === undefined || turn?.executionId !== executionId || turn.invocationId) {
    return {};
  }
  return {
    done: [
      ...(MAX_DONE_TURNS > 1 ? (record.done ?? []).slice(1 - MAX_DONE_TURNS) : []),
      {
        messageIds: turn.messageIds,
        text: answer,
        executionId,
      },
    ],
  };
}

/** Why a turn may not begin on `record`, or undefined when it may. */
function whyNotBegin(
  record: SessionRecord,
  start: {
    /** The turn is a durable invocation. */
    peer: boolean;
    messageIds: ReadonlyArray<string>;
    /** The messages were taken from storage, where they must still be. */
    kept: true | undefined;
    guarded: boolean;
    /** The execution the turn must still be on record under. */
    resumeId: string | undefined;
  },
): string | undefined {
  if (!start.peer && isPeer(record)) {
    return 'The recipient session requires a durable invocation.';
  }
  if (start.kept && (!start.guarded || !keepsDelivery(record, start.messageIds))) {
    return 'The saved input was no longer ready to take.';
  }
  if (start.resumeId !== undefined && record.turn?.executionId !== start.resumeId) {
    return 'The stored turn ended before it could resume.';
  }
  return undefined;
}

/** The record of a turn beginning on `ctx`, keeping what `prior` holds of the same turn. */
function begunTurn(
  prior: SessionRecord['turn'],
  {
    ctx,
    messageIds,
    flow,
    inputItems,
  }: {
    ctx: Context;
    messageIds: ReadonlyArray<string>;
    flow: TurnFlowRecord;
    inputItems: ReadonlyArray<Item> | undefined;
  },
): NonNullable<SessionRecord['turn']> {
  const same = prior?.executionId === ctx.id ? prior : undefined;
  // Kept until the turn ends, even when it resumes under a new execution (its
  // checkpoint was not written): how often it was cut counts toward giving up, and
  // the steers it had taken go with it then.
  const { cut, takenSteers } =
    same || (prior && isSameList(prior.messageIds, messageIds)) ? (prior ?? {}) : {};
  return {
    executionId: ctx.id,
    invocationId: same?.invocationId,
    messageIds: [
      ...messageIds,
    ],
    inputItems: same
      ? same.inputItems
      : inputItems && [
          ...inputItems,
        ],
    resourceId: same ? same.resourceId : ctx.resourceId,
    ...(flow.version === undefined
      ? {}
      : {
          version: flow.version,
        }),
    ...(flow.stored === undefined
      ? {}
      : {
          flow: flow.stored,
        }),
    // Kept until the turn ends: why it is not on the flow it began under.
    ...rebuildOf(prior, ctx.id, flow),
    ...(cut === undefined
      ? {}
      : {
          cut,
        }),
    ...(takenSteers && {
      takenSteers,
    }),
    // Kept until the turn ends: a host that dies part way through going on
    // must not find the same step stuck again.
    ...(same?.accept === undefined
      ? {}
      : {
          accept: same.accept,
        }),
  };
}

/** The rebuild failure the turn on `executionId` keeps: the one just found, else the one on record. */
function rebuildOf(
  turn: SessionRecord['turn'],
  executionId: string,
  flow: TurnFlowRecord,
): Pick<NonNullable<SessionRecord['turn']>, 'rebuild'> {
  const rebuild = flow.rebuild ?? (turn?.executionId === executionId ? turn.rebuild : undefined);
  return rebuild
    ? {
        rebuild,
      }
    : {};
}

/** What a run has spent, for its receipt. */
function usageOf(ctx: Context): {
  usage: TokenUsage;
} {
  return {
    usage: {
      ...ctx.tokens,
    },
  };
}

function withoutCut(turn: NonNullable<SessionRecord['turn']>): NonNullable<SessionRecord['turn']> {
  const { cut, ...rest } = turn;
  void cut;
  return rest;
}

function withoutTurn(record: SessionRecord): SessionRecord {
  const { turn, ...rest } = record;
  void turn;
  return rest;
}

/** The steers the turn on `ctx` has taken, in this run or an earlier one, for its record. */
function takenBy(
  ctx: Context,
  turn: NonNullable<SessionRecord['turn']>,
): Pick<NonNullable<SessionRecord['turn']>, 'takenSteers'> {
  const takenSteers = [
    ...new Set([
      ...(turn.takenSteers ?? []),
      ...takenSteersOf(ctx),
    ]),
  ];
  return takenSteers.length === 0
    ? {}
    : {
        takenSteers,
      };
}

/** @internal Ids of the steers the turn on `ctx` applied or dropped. */
export function takenSteersOf(ctx: Context): string[] {
  return ctx instanceof ContextImpl ? (ctx.ledger?.takenSteers() ?? []) : [];
}

/** The kept steers, without those the turn on record had taken: it is being given up. */
function steersWithout(
  { steers, turn }: SessionRecord,
  taken: ReadonlyArray<string>,
): SessionRecord['steers'] {
  return steers?.filter(({ id }) => !taken.includes(id) && !turn?.takenSteers?.includes(id));
}

function withQueued(record: SessionRecord, messages: readonly QueuedMessage[]): SessionRecord {
  if (messages.length === 0) {
    return record;
  }
  const kept = new Map(
    record.steers?.map((steer) => [
      steer.id,
      steer,
    ]),
  );
  for (const message of messages) {
    if (message.deliveryMode === 'interrupt') {
      continue;
    }
    kept.delete(message.id);
    kept.set(message.id, {
      id: message.id,
      input: message.input,
      deliveryMode: message.deliveryMode,
      enqueuedAt: message.enqueuedAt,
      resourceId: message.options.resourceId,
    });
  }
  return {
    ...record,
    steers: [
      ...kept.values(),
    ],
  };
}

/**
 * True when `delivered` is the turn's own messages coming round again. Some of them
 * is enough: a queue redelivers one at a time, and a wake hands them back together.
 */
export function isSameDelivery(
  turn: ReadonlyArray<string>,
  delivered: ReadonlyArray<string>,
): boolean {
  return delivered.length > 0 && delivered.every((id) => turn.includes(id));
}

function isSameList(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

function addUsage(total: SessionUsage, spent: TurnUsage): SessionUsage {
  const cost = (total.cost ?? 0) + spent.cost;
  const billedCost = (total.billedCost ?? 0) + spent.billedCost;
  const cachedTokens =
    spent.cachedTokens === undefined
      ? total.cachedTokens
      : (total.cachedTokens ?? 0) + spent.cachedTokens;
  const reasoningTokens =
    spent.reasoningTokens === undefined
      ? total.reasoningTokens
      : (total.reasoningTokens ?? 0) + spent.reasoningTokens;
  return {
    inputTokens: total.inputTokens + spent.inputTokens,
    outputTokens: total.outputTokens + spent.outputTokens,
    ...(cachedTokens !== undefined
      ? {
          cachedTokens,
        }
      : {}),
    ...(reasoningTokens !== undefined
      ? {
          reasoningTokens,
        }
      : {}),
    ...(cost > 0
      ? {
          cost,
        }
      : {}),
    ...(billedCost > 0
      ? {
          billedCost,
        }
      : {}),
  };
}

//#endregion

//#region Executions

/** `executions` with `executionId` added at the end, unless it is already there. */
function withExecution(executions: string[] | undefined, executionId: string): string[] {
  const known = executions ?? [];
  return known.includes(executionId)
    ? known
    : [
        ...known,
        executionId,
      ];
}

/**
 * @internal
 * Every execution a stored record names, oldest first, without repeats: those it
 * began, then remembered finished turns from records written before `executions`
 * was kept, then the turn in flight.
 */
export function executionsOf(record: SessionRecord | undefined): string[] {
  const ids = new Set(record?.executions);
  for (const turn of record?.done ?? []) {
    if (turn.executionId !== undefined) {
      ids.add(turn.executionId);
    }
  }
  if (record?.turn) {
    ids.delete(record.turn.executionId);
    ids.add(record.turn.executionId);
  }
  return [
    ...ids,
  ];
}

//#endregion
