import type { AcpSessionPolicy, Context, Item, StorageGuard } from '@noetic-tools/types';
import { Panic, Result, TaggedError } from 'better-result';
import type { EnsureContextWake, WorkflowContextScope } from '../../builders/workflow-contexts';
import { jsonDigest } from '../../util/json-digest';
import { ContextImpl, rootIdOf } from '../context-impl';
import type { Invocation, PinnedEntry, SessionRecord, SessionStore } from './session-store';
import { leaseKey } from './turn-lease';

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
export interface ContextAddress extends WorkflowContextScope {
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
export type InvocationReceipt = Omit<Invocation, 'input' | 'digest' | 'caller' | 'entry'>;

/** @public A refused or unavailable durable handoff. */
export class InvocationError extends TaggedError('InvocationError')<{
  reason: 'unavailable' | 'retired' | 'stale' | 'conflict' | 'missing';
  message: string;
}> {}

export type { EnsureContextWake } from '../../builders/workflow-contexts';

interface ContextRunHost {
  journal(wake: EnsureContextWake): ContextInvocations;
  wake(threadId: string): Promise<unknown>;
  now(): number;
  supportsSpawn(): boolean;
  transcript(threadId: string, provider: string): AcpSessionPolicy['transcript'];
}

const contextHosts = new WeakMap<object, ContextRunHost>();
export function bindContextRunHost(harness: object, host: ContextRunHost): void {
  contextHosts.set(harness, host);
}

export function contextRunHost(harness: object): ContextRunHost | undefined {
  return contextHosts.get(harness);
}

/** @public Open durable intake for a channel route backed by a context session. */
export function contextInvocations(
  harness: object,
  ensureWake: EnsureContextWake,
): ContextInvocations {
  return (
    contextHosts.get(harness)?.journal(ensureWake) ?? new ContextInvocations(undefined, ensureWake)
  );
}

/** @public Durable handoff to a context's session. */
export class ContextInvocations {
  /** @internal Use `contextInvocations`. */
  constructor(
    private readonly store: SessionStore | undefined,
    private readonly ensureWake: EnsureContextWake,
    private readonly now: () => number = Date.now,
  ) {}

  /** @internal Journal a handoff from the current parent step and its writer term. */
  async prepareChild(
    parent: Context,
    threadId: string,
    revision: string,
    input: readonly Item[] | (() => readonly Item[]),
    pin?: {
      entry: PinnedEntry;
      timeout?: number;
      current?: () => boolean;
    },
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
        guard: this.callerGuard(parent, ticket, pin?.current),
        needsIdle: parent.inInvocation,
        entry: pin?.entry,
        until: pin?.timeout === undefined ? undefined : this.now() + pin.timeout,
      })
    ).map((receipt) => ({
      ...ticket,
      until: receipt.until,
    }));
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
    entry,
    needsIdle,
    until,
  }: {
    ticket: InvocationTicket;
    revision: string;
    input: readonly Item[] | (() => readonly Item[]);
    caller?: string;
    guard?: StorageGuard;
    entry?: PinnedEntry;
    needsIdle?: boolean;
    until?: number;
  }): Promise<Result<InvocationReceipt, InvocationError>> {
    let draft:
      | {
          digest: string;
          input: readonly Item[];
        }
      | undefined;
    return this.change(
      ticket,
      async (prior) => {
        if (
          prior &&
          (prior.revision !== revision || (prior.status !== 'withdrawn' && prior.caller !== caller))
        ) {
          return refused('conflict');
        }
        if (prior && caller !== undefined) {
          return Result.ok({
            ...prior,
            fence: ticket.fence,
          });
        }
        if (!draft) {
          const items = typeof input === 'function' ? input() : input;
          draft = {
            digest: await jsonDigest(
              entry
                ? {
                    input: items,
                    entry,
                  }
                : items,
            ),
            input: items,
          };
        }
        if (prior?.digest && prior.digest !== draft.digest) {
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
                entry,
                until,
                digest: draft.digest,
                input: [
                  ...draft.input,
                ],
                status: 'pending',
              },
        );
      },
      {
        guard,
        needsIdle,
      },
    );
  }

  /** Make the prepared input durably runnable. A replay repairs wake scheduling. */
  accept(
    ticket: InvocationTicket,
    guard?: StorageGuard,
  ): Promise<Result<InvocationReceipt, InvocationError>> {
    return this.admit(ticket, {
      guard,
    });
  }

  /** @internal Accept a child only while the parent still owns the step that prepared it. */
  async acceptChild(
    parent: Context,
    ticket: InvocationTicket,
    current?: () => boolean,
  ): Promise<Result<InvocationReceipt, InvocationError>> {
    if (!(parent instanceof ContextImpl) || !parent.ledger || parent.threadId === ticket.threadId) {
      return refused('conflict');
    }
    if (!this.store?.swapGuarded) {
      return refused('unavailable');
    }
    return this.admit(ticket, {
      caller: parent.threadId,
      guard: this.callerGuard(parent, ticket, current),
      allowed: (prior) =>
        !parent.aborted && prior !== undefined && ticket.id === childId(parent, prior.revision),
      needsIdle: parent.inInvocation,
    });
  }

  private callerGuard(
    parent: ContextImpl,
    ticket: InvocationTicket,
    current?: () => boolean,
  ): StorageGuard {
    const ledger = parent.ledger;
    const guard = parent.writerGuard();
    return {
      key: guard.key,
      check: (stored) =>
        guard.check(stored) &&
        (current?.() ?? true) &&
        (ticket.until === undefined || this.now() < ticket.until) &&
        ledger?.writerTerm === ticket.fence,
    };
  }

  /** @internal Check the caller's current lease before publishing a saved child result. */
  async canReceive(parent: ContextImpl, ticket: InvocationTicket): Promise<boolean> {
    return (
      (await this.store?.allows(
        this.callerGuard(parent, {
          ...ticket,
          until: undefined,
        }),
      )) === true
    );
  }

  private async admit(
    ticket: InvocationTicket,
    scope: {
      caller?: string;
      guard?: StorageGuard;
      allowed?: (prior: Invocation | undefined) => boolean;
      needsIdle?: boolean;
    },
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
        if (scope.caller !== prior.caller) {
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
      scope,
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
          entry: undefined,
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
    change: (
      prior: Invocation | undefined,
    ) => Result<Invocation, InvocationError> | Promise<Result<Invocation, InvocationError>>,
    check?: {
      guard?: StorageGuard;
      allowed?(prior: Invocation | undefined): boolean;
      needsIdle?: boolean;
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
        if (record && !isPeer(record)) {
          return refused('conflict');
        }
        const invocations = record?.invocations ?? [];
        const prior = invocations.find((row) => row.id === ticket.id);
        if ((prior && ticket.fence < prior.fence) || (check?.allowed && !check.allowed(prior))) {
          return refused('stale');
        }
        if (
          check?.needsIdle &&
          (!prior || prior.status === 'pending') &&
          (record?.turn || invocations.some((row) => row.status === 'queued'))
        ) {
          return refused('conflict');
        }
        const next = yield* Result.await(Promise.resolve(change(prior)));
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
export function queuedInvocation(
  record: SessionRecord | undefined,
  {
    revision,
    ownsEntry,
  }: {
    revision: string | undefined;
    ownsEntry(entry: PinnedEntry): boolean;
  },
): Invocation | undefined {
  if (!record || record.turn || record.retired) {
    return undefined;
  }
  const head = record.invocations?.find((row) => row.status === 'queued');
  return head && (head.entry ? ownsEntry(head.entry) : head.revision === revision)
    ? head
    : undefined;
}

/** Promote one invocation only while the thread is idle. Wake replays the saved input. */
export async function runnableInvocation({
  store,
  threadId,
  revision,
  now,
  ownsEntry,
}: {
  store: SessionStore;
  threadId: string;
  revision: string | undefined;
  now(): number;
  ownsEntry(entry: PinnedEntry): boolean;
}): Promise<SessionRecord['turn']> {
  const { raw, record } = await store.read(threadId);
  const ready = queuedInvocation(record, {
    revision,
    ownsEntry,
  });
  if (!record || !ready || !store.swap) {
    return record?.turn;
  }
  const due = ready.until;
  const expired = due !== undefined && due <= now();
  const turn: SessionRecord['turn'] = expired
    ? undefined
    : {
        executionId: ready.executionId,
        invocationId: ready.id,
        entry: ready.entry,
        messageIds: [
          ready.id,
        ],
        inputItems: ready.input,
        version: ready.revision,
      };
  const updated: SessionRecord = {
    ...record,
    turn,
    invocations: record.invocations?.map((row) =>
      row === ready
        ? {
            ...row,
            status: expired ? 'withdrawn' : 'running',
            input: undefined,
            entry: undefined,
          }
        : row,
    ),
  };
  const saved =
    !expired && due !== undefined
      ? await store.swapGuarded?.({
          key: threadId,
          prev: raw,
          next: updated,
          guard: {
            key: leaseKey(threadId),
            check: () => now() < due,
          },
        })
      : await store.swap(threadId, raw, updated);
  return saved ? turn : (await store.load(threadId))?.turn;
}

export function finishInvocation(
  record: SessionRecord,
  status: 'completed' | 'failed' | 'withdrawn',
  answer?: {
    text: string;
    completedAt: number;
  },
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
                ...answer,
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

export function childId(parent: ContextImpl, revision: string): string {
  return invocationId(rootIdOf(parent), JSON.stringify(parent.dispatchPath()), revision);
}

function receiptOf({
  input: _input,
  digest: _digest,
  caller: _caller,
  entry: _entry,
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
