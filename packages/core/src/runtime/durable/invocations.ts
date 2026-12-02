import type { Context, Item, StorageGuard } from '@noetic-tools/types';
import { Panic, Result, TaggedError } from 'better-result';
import { jsonDigest } from '../../util/json-digest';
import { ContextImpl, rootIdOf } from '../context-impl';
import type { Invocation, SessionRecord, SessionStore } from './session-store';
import { leaseKey } from './turn-lease';

const PREFIX = 'noetic:context:v1:';

export function isContextThread(threadId: string): boolean {
  return threadId.startsWith(PREFIX);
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

/** @public Create an invocation ID from the full parent path, including loop and branch positions. */
export function invocationId(executionId: string, path: string, revision: string): string {
  return JSON.stringify([
    executionId,
    path,
    revision,
  ]);
}

/** @public A handoff ticket. The host must advance the fence when it replaces the parent writer. */
export interface InvocationTicket {
  threadId: string;
  id: string;
  fence: number;
  until?: number;
}

/** @public Receipt kept across executor restarts. */
export type InvocationReceipt = Omit<Invocation, 'input' | 'digest' | 'caller'>;

/** @public A refused or unavailable durable handoff. */
export class InvocationError extends TaggedError('InvocationError')<{
  reason: 'unavailable' | 'retired' | 'stale' | 'conflict' | 'missing';
  message: string;
}> {}

/** @public Register or repair a durable sweep that runs while accepted work can remain. */
export type EnsureContextWake = (threadId: string) => Promise<boolean>;

/** @public Durable handoff to a context's session. */
export class ContextInvocations {
  /** @internal Use AgentHarness.contextInvocations(). */
  constructor(
    private readonly store: SessionStore | undefined,
    private readonly ensureWake: EnsureContextWake,
    private readonly now: () => number = Date.now,
  ) {}

  /** Journal a handoff from the current parent step and its writer term. */
  async prepareChild(
    parent: Context,
    threadId: string,
    revision: string,
    input: readonly Item[],
  ): Promise<Result<InvocationTicket, InvocationError>> {
    if (!(parent instanceof ContextImpl) || parent.threadId === threadId || parent.aborted) {
      return refused('conflict');
    }
    const fence = parent.ledger?.writerTerm;
    if (!parent.currentDispatch() || fence === undefined || !this.store?.swapGuarded) {
      return refused('unavailable');
    }
    const ticket = {
      threadId,
      id: childId(parent, revision),
      fence,
    };
    return (
      await this.stage({
        ticket,
        revision,
        input,
        caller: parent.threadId,
        guard: this.callerGuard(parent, ticket),
      })
    ).map(() => ticket);
  }

  /** Read the revision and identity of a thread's next runnable or in-flight invocation. */
  async next(threadId: string): Promise<InvocationReceipt | undefined> {
    const record = (await this.store?.read(threadId))?.record;
    const active = record?.turn?.invocationId;
    const next = record?.invocations?.find((row) =>
      active ? row.id === active : row.status === 'queued',
    );
    return next && receiptOf(next);
  }

  /** Save the resolved input and revision before attempting the handoff. */
  prepare(
    ticket: InvocationTicket,
    revision: string,
    input: readonly Item[],
  ): Promise<Result<InvocationReceipt, InvocationError>> {
    return this.stage({
      ticket,
      revision,
      input,
    });
  }

  private async stage({
    ticket,
    revision,
    input,
    caller,
    guard,
  }: {
    ticket: InvocationTicket;
    revision: string;
    input: readonly Item[];
    caller?: string;
    guard?: StorageGuard;
  }): Promise<Result<InvocationReceipt, InvocationError>> {
    const digest = await jsonDigest(input);
    return this.change(
      ticket,
      (prior) => {
        if (
          prior &&
          (prior.revision !== revision || (prior.status !== 'withdrawn' && prior.caller !== caller))
        ) {
          return refused('conflict');
        }
        if (prior?.digest && prior.digest !== digest) {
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
                caller,
                digest,
                input: [
                  ...input,
                ],
                status: 'pending',
              },
        );
      },
      {
        guard,
      },
    );
  }

  /** Make the prepared input durably runnable. A replay repairs wake scheduling. */
  async accept(ticket: InvocationTicket): Promise<Result<InvocationReceipt, InvocationError>> {
    return this.admit(ticket);
  }

  /** Accept a child only while the parent still owns the step that prepared it. */
  async acceptChild(
    parent: Context,
    ticket: InvocationTicket,
  ): Promise<Result<InvocationReceipt, InvocationError>> {
    if (!(parent instanceof ContextImpl) || !parent.ledger || parent.threadId === ticket.threadId) {
      return refused('conflict');
    }
    if (!this.store?.swapGuarded) {
      return refused('unavailable');
    }
    return this.admit(
      ticket,
      this.callerGuard(parent, ticket),
      (prior) =>
        !parent.aborted && prior !== undefined && ticket.id === childId(parent, prior.revision),
    );
  }

  private callerGuard(parent: ContextImpl, ticket: InvocationTicket): StorageGuard {
    const ledger = parent.ledger;
    const executionId = rootIdOf(parent);
    const path = parent.dispatchPath();
    return {
      key: leaseKey(parent.threadId),
      check: (stored) =>
        !parent.aborted &&
        (ticket.until === undefined || this.now() < ticket.until) &&
        ledger?.writerTerm === ticket.fence &&
        ledger.ownsWriter(stored, executionId, path),
    };
  }

  private async admit(
    ticket: InvocationTicket,
    guard?: StorageGuard,
    allowed?: (prior: Invocation | undefined) => boolean,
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
        if (guard?.key !== (prior.caller === undefined ? undefined : leaseKey(prior.caller))) {
          return refused('conflict');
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
      {
        guard,
        allowed,
      },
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
      try: async () => (await this.store?.read(ticket.threadId))?.record,
      catch: storageError,
    });
    return read.andThen((record) => {
      const invocation = record?.invocations?.find((row) => row.id === ticket.id);
      return invocation
        ? Result.ok(receiptOf(invocation))
        : refused(record?.retired ? 'retired' : 'missing');
    });
  }

  /** Drop the result after the parent can no longer replay it, leaving its admission fence. */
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
      });
    });
  }

  private async change(
    ticket: InvocationTicket,
    change: (prior: Invocation | undefined) => Result<Invocation, InvocationError>,
    check?: {
      guard?: StorageGuard;
      allowed?(prior: Invocation | undefined): boolean;
    },
  ): Promise<Result<InvocationReceipt, InvocationError>> {
    const store = this.store;
    if (!store?.swap || !isContextThread(ticket.threadId)) {
      return refused('unavailable');
    }
    if (!Number.isSafeInteger(ticket.fence) || ticket.fence < 0) {
      return refused('stale');
    }
    const swap = store.swap.bind(store);
    const guard = check?.guard;
    return Result.gen(async function* (this: ContextInvocations) {
      for (let attempt = 0; attempt < 12; attempt += 1) {
        const { raw, record } = yield* Result.await(
          Result.tryPromise({
            try: () => store.read(ticket.threadId),
            catch: storageError,
          }),
        );
        if (ticket.until !== undefined && this.now() >= ticket.until) {
          return refused('stale');
        }
        if (record?.retired) {
          return refused('retired');
        }
        if (raw !== null && !record) {
          return refused('unavailable');
        }
        const invocations = record?.invocations ?? [];
        const prior = invocations.find((row) => row.id === ticket.id);
        if ((prior && ticket.fence < prior.fence) || (check?.allowed && !check.allowed(prior))) {
          return refused('stale');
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
}

/** Promote one invocation only while the thread is idle. Wake replays the saved input. */
export async function runnableInvocation(
  store: SessionStore,
  threadId: string,
  revision: string | undefined,
): Promise<SessionRecord['turn']> {
  const { raw, record } = await store.read(threadId);
  const ready = record?.invocations?.find((row) => row.status === 'queued');
  if (
    !record ||
    record.turn ||
    !ready ||
    ready.revision !== revision ||
    !store.swap ||
    record.retired
  ) {
    return record?.turn;
  }
  const turn: NonNullable<SessionRecord['turn']> = {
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
            ...ready,
            status: 'running',
            input: undefined,
          }
        : row,
    ),
  });
  return saved ? turn : (await store.load(threadId))?.turn;
}

export function finishInvocation(
  record: SessionRecord,
  status: 'completed' | 'failed' | 'withdrawn',
  text?: string,
): Pick<SessionRecord, 'invocations'> {
  const id = record.turn?.invocationId;
  return id === undefined
    ? {}
    : {
        invocations: record.invocations?.map((row) =>
          row.id === id
            ? {
                ...row,
                status,
                text,
              }
            : row,
        ),
      };
}

function identity(ticket: InvocationTicket) {
  return {
    id: ticket.id,
    fence: ticket.fence,
    executionId: crypto.randomUUID(),
  };
}

function childId(parent: ContextImpl, revision: string): string {
  return invocationId(rootIdOf(parent), JSON.stringify(parent.dispatchPath()), revision);
}

function receiptOf({
  input: _input,
  digest: _digest,
  caller: _caller,
  ...receipt
}: Invocation): InvocationReceipt {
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
