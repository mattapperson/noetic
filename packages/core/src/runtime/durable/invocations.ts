import type { Item, StorageGuard } from '@noetic-tools/types';
import { realHarnessOf } from '@noetic-tools/types';
import { Panic, Result, TaggedError } from 'better-result';
import { jsonDigest } from '../../util/json';
import type { Invocation, SessionRecord, SessionStore, StoredSession } from './session-store';

const PREFIX = 'noetic:context:v1:';

export function isContextThread(threadId: string): boolean {
  if (!threadId.startsWith(PREFIX)) {
    return false;
  }
  const encoded = threadId.slice(PREFIX.length);
  const decoded = Result.try((): unknown => JSON.parse(encoded));
  return (
    decoded.isOk() &&
    Array.isArray(decoded.value) &&
    decoded.value.length === 6 &&
    decoded.value.every((part) => typeof part === 'string') &&
    JSON.stringify(decoded.value) === encoded
  );
}

/** Stored claims distinguish a peer from a pre-existing thread using the same spelling. */
export function isPeer(record: SessionRecord | undefined): boolean {
  return record?.invocations !== undefined || record?.retired === true;
}

/** @public A context's owner and the generation of its name. */
export interface ContextAddress {
  account: string;
  workspace: string;
  agent: string;
  conversation: string;
  key: string;
  generation: string;
}

/**
 * @public The thread for an explicitly scoped context. For an ephemeral context,
 * use the stable invocation ID as its generation.
 */
export function contextThread(address: ContextAddress): string {
  const { account, workspace, agent, conversation, key, generation } = address;
  return (
    PREFIX +
    JSON.stringify([
      account,
      workspace,
      agent,
      conversation,
      key,
      generation,
    ])
  );
}

/** @public A handoff ticket. The mailbox advances the fence when it replaces an intake claim. */
export interface InvocationTicket {
  threadId: string;
  id: string;
  fence: number;
  until?: number;
}

/** @public Receipt kept across executor restarts. */
export type InvocationReceipt = Omit<Invocation, 'input' | 'digest'> & {
  /**
   * The run has nothing to do yet: it is parked and neither an answer nor its time has
   * come, it was cut off and its back-off is not over, or it is stuck until the host
   * settles it.
   */
  waiting?: true;
};

type StoredTurn = NonNullable<SessionRecord['turn']>;

/** @public A refused or unavailable durable handoff. */
export class InvocationError extends TaggedError('InvocationError')<{
  reason: 'unavailable' | 'retired' | 'stale' | 'conflict' | 'missing';
  message: string;
}> {}

/** @public Ensure a durable sweep can wake accepted work. */
export type EnsureContextWake = (threadId: string) => Promise<boolean>;

interface ContextRunHost {
  journal(wake: EnsureContextWake): ContextInvocations;
}

const contextHosts = new WeakMap<object, ContextRunHost>();
export function bindContextRunHost(harness: object, host: ContextRunHost): void {
  contextHosts.set(realHarnessOf(harness), host);
}

/** @public Open durable intake for a channel route backed by a context session. */
export function contextInvocations(
  harness: object,
  ensureWake: EnsureContextWake,
): ContextInvocations {
  return (
    contextHosts.get(realHarnessOf(harness))?.journal(ensureWake) ??
    new ContextInvocations(undefined, ensureWake)
  );
}

/** @public Durable handoff to a context's session. */
export class ContextInvocations {
  /** @internal Use `contextInvocations`. */
  constructor(
    private readonly store: SessionStore | undefined,
    private readonly ensureWake: EnsureContextWake,
    private readonly now: () => number = Date.now,
    /** Whether a thread's turn in flight has nothing to do yet. */
    private readonly rests: (threadId: string, turn: StoredTurn) => Promise<boolean> = async () =>
      false,
  ) {}

  /** Read the revision and identity of a thread's next runnable or in-flight invocation. */
  async next(threadId: string): Promise<InvocationReceipt | undefined> {
    const record = (await this.store?.read(threadId))?.record;
    const active = record?.turn?.invocationId;
    const next = record?.invocations?.find((row) =>
      active ? row.id === active : row.status === 'queued',
    );
    return next && this.read(next, threadId, record?.turn);
  }

  /** Save resolved route input and revision before attempting intake. */
  async prepare(
    ticket: InvocationTicket,
    revision: string,
    input: readonly Item[],
  ): Promise<Result<InvocationReceipt, InvocationError>> {
    const items = structuredClone([
      ...input,
    ]);
    const digest = await jsonDigest(items);
    return this.change(ticket, (prior) => {
      if (prior && (prior.revision !== revision || (prior.digest && prior.digest !== digest))) {
        return refused('conflict');
      }
      return Result.ok(
        prior
          ? {
              ...prior,
              fence: ticket.fence,
            }
          : {
              ...identity(ticket),
              revision,
              digest,
              input: items,
              status: 'pending',
            },
      );
    });
  }

  /** Make the prepared input durably runnable. A replay repairs wake scheduling. */
  async accept(
    ticket: InvocationTicket,
    guard?: StorageGuard,
  ): Promise<Result<InvocationReceipt, InvocationError>> {
    if (!this.store?.swap) {
      return refused('unavailable');
    }
    const wake = await Result.tryPromise({
      try: () => this.ensureWake(ticket.threadId),
      catch: storageError,
    });
    if (wake.isErr()) {
      return Result.err(wake.error);
    }
    if (!wake.value) {
      return refused('unavailable');
    }
    return this.change(
      ticket,
      (prior) => {
        if (!prior) {
          return refused('missing');
        }
        if (prior.fence !== ticket.fence) {
          return refused('stale');
        }
        return Result.ok(
          prior.status === 'pending'
            ? {
                ...prior,
                status: 'queued',
              }
            : prior,
        );
      },
      guard,
    );
  }

  /** Race admission with withdrawal under the same fence. A running turn keeps its receipt. */
  withdraw(
    ticket: InvocationTicket,
    revision: string,
    acceptedWins = false,
  ): Promise<Result<InvocationReceipt, InvocationError>> {
    return this.change(ticket, (prior) => {
      if (prior && prior.revision !== revision) {
        return refused('conflict');
      }
      if (!prior || prior.status === 'pending' || (!acceptedWins && prior.status === 'queued')) {
        return Result.ok({
          ...(prior ?? {
            ...identity(ticket),
            revision,
          }),
          fence: ticket.fence,
          status: 'withdrawn',
          input: undefined,
        });
      }
      return Result.ok(prior);
    });
  }

  async receipt(
    ticket: Pick<InvocationTicket, 'threadId' | 'id'>,
  ): Promise<Result<InvocationReceipt, InvocationError>> {
    const read = await Result.tryPromise({
      try: async () => {
        const record = (await this.store?.read(ticket.threadId))?.record;
        const invocation = record?.invocations?.find((row) => row.id === ticket.id);
        return {
          retired: record?.retired,
          receipt: invocation && (await this.read(invocation, ticket.threadId, record?.turn)),
        };
      },
      catch: storageError,
    });
    return read.andThen(({ receipt, retired }) =>
      receipt ? Result.ok(receipt) : refused(retired ? 'retired' : 'missing'),
    );
  }

  /** Drop the result after the mailbox can no longer replay it, leaving its admission fence. */
  prune(ticket: InvocationTicket): Promise<Result<InvocationReceipt, InvocationError>> {
    return this.change(ticket, (prior) => {
      if (!prior) {
        return refused('missing');
      }
      if (prior.status === 'pending' || prior.status === 'queued' || prior.status === 'running') {
        return refused('conflict');
      }
      return Result.ok({
        ...prior,
        text: undefined,
        usage: undefined,
        failure: undefined,
      });
    });
  }

  /** The receipt as it stands against the thread's turn. */
  private async read(
    invocation: Invocation,
    threadId: string,
    turn: SessionRecord['turn'],
  ): Promise<InvocationReceipt> {
    const receipt = receiptOf(invocation);
    if (turn?.invocationId !== invocation.id || !(await this.rests(threadId, turn))) {
      return receipt;
    }
    return {
      ...receipt,
      waiting: true,
    };
  }

  private async change(
    ticket: InvocationTicket,
    change: (prior: Invocation | undefined) => Result<Invocation, InvocationError>,
    guard?: StorageGuard,
  ): Promise<Result<InvocationReceipt, InvocationError>> {
    const store = this.store;
    if (!store?.swap || !isContextThread(ticket.threadId)) {
      return refused('unavailable');
    }
    if (!Number.isSafeInteger(ticket.fence) || ticket.fence < 0) {
      return refused('stale');
    }
    const swap = store.swap.bind(store);
    return Result.gen(async function* (this: ContextInvocations) {
      for (let attempt = 0; attempt < 12; attempt += 1) {
        const { raw, record } = yield* Result.await(
          Result.tryPromise({
            try: () => store.read(ticket.threadId),
            catch: storageError,
          }),
        );
        const invocations = record?.invocations ?? [];
        const prior = invocations.find((row) => row.id === ticket.id);
        const reason = this.refusalOf(ticket, {
          raw,
          record,
          prior,
        });
        if (reason) {
          return refused(reason);
        }
        const next = yield* change(prior);
        const updated = {
          items: [],
          ...record,
          invocations: prior
            ? invocations.map((row) => (row === prior ? next : row))
            : [
                ...invocations,
                next,
              ],
        };
        const saved = yield* Result.await(
          Result.tryPromise({
            try: async () =>
              guard
                ? ((await store.swapGuarded?.({
                    key: ticket.threadId,
                    prev: raw,
                    next: updated,
                    guard,
                  })) ?? false)
                : prior === next || (await swap(ticket.threadId, raw, updated)),
            catch: storageError,
          }),
        );
        if (saved) {
          return Result.ok(receiptOf(next));
        }
      }
      return refused('unavailable');
    }, this);
  }

  /** Why `ticket` may not change the thread as it was just read, if it may not. */
  private refusalOf(
    ticket: InvocationTicket,
    {
      raw,
      record,
      prior,
    }: StoredSession & {
      prior: Invocation | undefined;
    },
  ): InvocationError['reason'] | undefined {
    if (ticket.until !== undefined && this.now() >= ticket.until) {
      return 'stale';
    }
    if (record?.retired) {
      return 'retired';
    }
    if (raw !== null && !record) {
      return 'unavailable';
    }
    if (record && !isPeer(record)) {
      return 'conflict';
    }
    if (prior && ticket.fence < prior.fence) {
      return 'stale';
    }
    return undefined;
  }
}

/** True for a turn that failed or was cancelled, unless a decision about it landed since. */
export function isTurnStopped(turn: StoredTurn): boolean {
  return turn.stopped !== undefined && !turn.parked && !turn.answerReady;
}

/** Whether no host runs `turn` or goes on with it unasked: it is parked, or stuck. */
export function isResting(turn: StoredTurn): boolean {
  return turn.parked !== undefined || turn.stuck !== undefined;
}

/** Whether an abort stopped `turn` as it was resting, and could not take it off the record. */
export function isAbortedRest(turn: StoredTurn): boolean {
  return isResting(turn) && turn.stopped !== undefined;
}

/**
 * Whether the thread gave up the invocation that `turn` runs: only an abort does. The mark is there
 * before the invocation is withdrawn, so a wake or another abort can do that when the host did not.
 */
export function isAbortedInvocation(turn: StoredTurn): boolean {
  return turn.invocationId !== undefined && turn.sentAgain !== undefined;
}

/**
 * Whether an abort stopped `turn` as it ran, and it stays on record only for its messages, should
 * they come again. All of them did when it goes on, and none is `kept` to run after it.
 */
export function isAbortedRun(
  turn: StoredTurn,
  kept: ReadonlyArray<{
    id: string;
  }> = [],
): boolean {
  const { sentAgain } = turn;
  return (
    sentAgain !== undefined &&
    turn.invocationId === undefined &&
    isTurnStopped(turn) &&
    !turn.messageIds.every(
      (id) => sentAgain.includes(id) && !kept.some((message) => message.id === id),
    )
  );
}

/** Whether `turn` failed as it ran, for good: nothing but its own messages, or a wake that names it, runs it. */
export function isFailedRun(turn: StoredTurn): boolean {
  return turn.sentAgain === undefined && turn.invocationId === undefined && isTurnStopped(turn);
}

/** True once a parked turn has something to do: its answer came, or its time did. */
export function isParkDue(turn: StoredTurn, now: number): boolean {
  const until = turn.parked?.until;
  return turn.answerReady === true || (until !== undefined && until <= now);
}

/** Promote one invocation only while the thread is idle. Wake replays the saved input. */
export function queuedInvocation(
  record: SessionRecord | undefined,
  revision: string | undefined,
): Invocation | undefined {
  if (!record || record.turn || record.retired) {
    return undefined;
  }
  const head = record.invocations?.find((row) => row.status === 'queued');
  return head?.revision === revision ? head : undefined;
}

/** Promote one invocation only while the thread is idle. Wake replays the saved input. */
export async function runnableInvocation({
  store,
  threadId,
  revision,
  executionId,
}: {
  store: SessionStore;
  threadId: string;
  revision: string | undefined;
  /** Promote the next invocation only when it is this run. */
  executionId?: string;
}): Promise<SessionRecord['turn']> {
  const { raw, record } = await store.read(threadId);
  const ready = queuedInvocation(record, revision);
  if (!record || !ready || !store.swap) {
    return record?.turn;
  }
  if (executionId !== undefined && ready.executionId !== executionId) {
    return undefined;
  }
  const turn = {
    executionId: ready.executionId,
    invocationId: ready.id,
    messageIds: [
      ready.id,
    ],
    inputItems: ready.input,
    version: ready.revision,
  };
  const saved = await store.swap(threadId, raw, {
    ...record,
    turn,
    invocations: record.invocations?.map((row) =>
      row === ready
        ? {
            ...row,
            status: 'running' as const,
            input: undefined,
          }
        : row,
    ),
  });
  return saved ? turn : (await store.load(threadId))?.turn;
}

/** `record`'s invocations, with `change` applied to the one its turn runs. */
export function updateInvocation(
  record: SessionRecord,
  change: Partial<Invocation>,
): Pick<SessionRecord, 'invocations'> {
  const id = record.turn?.invocationId;
  return id === undefined
    ? {}
    : {
        invocations: record.invocations?.map((row) =>
          row.id === id
            ? {
                ...row,
                ...change,
              }
            : row,
        ),
      };
}

export function finishInvocation(
  record: SessionRecord,
  status: 'completed' | 'failed' | 'withdrawn',
  outcome?: Pick<Invocation, 'text' | 'completedAt' | 'usage' | 'failure'>,
): Pick<SessionRecord, 'invocations'> {
  return updateInvocation(record, {
    ...outcome,
    status,
  });
}

function identity(ticket: InvocationTicket) {
  return {
    id: ticket.id,
    fence: ticket.fence,
    executionId: crypto.randomUUID(),
  };
}

function receiptOf({ input: _input, digest: _digest, ...receipt }: Invocation): InvocationReceipt {
  return receipt;
}

function refused(reason: InvocationError['reason']): Result<never, InvocationError> {
  return Result.err(
    new InvocationError({
      reason,
      message: 'Context invocation: ' + reason,
    }),
  );
}

function storageError(error: unknown): InvocationError {
  if (Panic.is(error)) {
    throw error;
  }
  return new InvocationError({
    reason: 'unavailable',
    message: 'Context invocation storage needs recovery.',
  });
}
