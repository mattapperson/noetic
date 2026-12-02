import type { Context, Item } from '@noetic-tools/types';
import { Result, TaggedError } from 'better-result';
import { jsonDigest } from '../../util/json-digest';
import { ContextImpl, rootIdOf } from '../context-impl';
import type { Invocation, SessionRecord, SessionStore } from './session-store';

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
export type InvocationReceipt = Omit<Invocation, 'input' | 'digest'>;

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
    const path = parent.currentDispatch()?.path;
    const fence = parent.ledger?.writerTerm;
    if (!path || fence === undefined) {
      return refused('unavailable');
    }
    await parent.ledger?.verifyHeld();
    const ticket = {
      threadId,
      id: invocationId(rootIdOf(parent), path, revision),
      fence,
    };
    return (await this.prepare(ticket, revision, input)).map(() => ticket);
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
  async prepare(
    ticket: InvocationTicket,
    revision: string,
    input: readonly Item[],
  ): Promise<Result<InvocationReceipt, InvocationError>> {
    const digest = await jsonDigest(input);
    return this.change(ticket, (prior) => {
      if (prior && prior.revision !== revision) {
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
              digest,
              input: [
                ...input,
              ],
              status: 'pending',
            },
      );
    });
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
    const ledger = parent.ledger;
    return this.admit(ticket, async (prior) => {
      if (
        !prior ||
        parent.aborted ||
        ticket.fence !== ledger.writerTerm ||
        ticket.id !== invocationId(rootIdOf(parent), parent.currentPath(), prior.revision)
      ) {
        return false;
      }
      await ledger.verifyHeld();
      return !parent.aborted;
    });
  }

  private async admit(
    ticket: InvocationTicket,
    allowed?: (prior: Invocation | undefined) => Promise<boolean>,
  ): Promise<Result<InvocationReceipt, InvocationError>> {
    if (!this.store?.swap || !(await this.ensureWake(ticket.threadId))) {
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
      allowed,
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
    const record = (await this.store?.read(ticket.threadId))?.record;
    const invocation = record?.invocations?.find((row) => row.id === ticket.id);
    return invocation
      ? Result.ok(receiptOf(invocation))
      : refused(record?.retired ? 'retired' : 'missing');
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
    allowed?: (prior: Invocation | undefined) => Promise<boolean>,
  ): Promise<Result<InvocationReceipt, InvocationError>> {
    const store = this.store;
    if (!store?.swap || !isContextThread(ticket.threadId)) {
      return refused('unavailable');
    }
    if (!Number.isSafeInteger(ticket.fence) || ticket.fence < 0) {
      return refused('stale');
    }
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const { raw, record } = await store.read(ticket.threadId);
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
      if (prior && ticket.fence < prior.fence) {
        return refused('stale');
      }
      if (allowed && !(await allowed(prior))) {
        return refused('stale');
      }
      const result = change(prior);
      if (result.isErr()) {
        return Result.err(result.error);
      }
      const next = result.value;
      if (
        prior === next ||
        (await store.swap(ticket.threadId, raw, {
          items: [],
          ...record,
          invocations: prior
            ? invocations.map((row) => (row === prior ? next : row))
            : [
                ...invocations,
                next,
              ],
        }))
      ) {
        return Result.ok(receiptOf(next));
      }
    }
    return refused('unavailable');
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
