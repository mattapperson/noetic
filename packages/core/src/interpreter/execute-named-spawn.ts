import type { Context, InputMessageItem } from '@noetic-tools/types';
import { NoeticConfigError, NoeticErrorImpl } from '@noetic-tools/types';
import type { NamedSpawn } from '../builders/workflow-contexts';
import { workflowSource } from '../builders/workflow-source';
import { emitFrameworkEvent, getBroadcaster } from '../runtime/broadcaster-utils';
import { ContextImpl } from '../runtime/context-impl';
import type {
  ContextInvocations,
  InvocationReceipt,
  InvocationTicket,
} from '../runtime/durable/invocations';
import { childId, contextRunHost, contextThread } from '../runtime/durable/invocations';
import { sleep } from '../runtime/held-calls';

const POLL_MS = 250;

export async function executeNamedSpawn({
  ctx,
  input,
  plan,
  stepId,
  timeout,
}: {
  ctx: Context;
  input: string;
  plan: NamedSpawn;
  stepId: string;
  timeout?: number;
}): Promise<string> {
  const host = contextRunHost(ctx.harness);
  const revision = ctx instanceof ContextImpl ? ctx.ledger?.flowVersion : undefined;
  if (!host?.supportsSpawn() || !(ctx instanceof ContextImpl) || revision === undefined) {
    throw new NoeticConfigError({
      code: 'CONTEXT_SPAWN_UNAVAILABLE',
      message: 'A named spawn needs a leased turn on a stored JSON workflow.',
      hint: 'Use the normal execute() call on a workflow and enable guarded session storage.',
    });
  }
  const threadId = contextThread({
    ...plan.scope,
    key: plan.key,
    generation: plan.generation,
  });
  if (ctx.threadId === threadId) {
    throw spawnFailed(stepId, 'The context is already waiting for this spawn.');
  }
  if (!plan.current()) {
    throw spawnFailed(stepId, 'The context generation is no longer registered.');
  }
  if (!(await plan.ensureWake(ctx.threadId))) {
    throw spawnFailed(stepId, 'The caller has no durable wake.');
  }
  const journal = host.journal(plan.ensureWake);
  const prepared = await journal.prepareChild(
    ctx,
    threadId,
    revision,
    () => [
      inputItem(childId(ctx, revision), input),
      ...(plan.items?.(input, ctx) ?? []),
    ],
    {
      timeout,
      current: plan.current,
      entry: {
        key: plan.key,
        generation: plan.generation,
        source: workflowSource({
          document: plan.document,
          workflows: plan.workflows,
          contexts: plan.contexts,
          wrapper: plan.wrapper
            ? {
                id: plan.wrapper,
              }
            : undefined,
        }),
        argument: input,
      },
    },
  );
  if (prepared.isErr()) {
    throw spawnFailed(stepId, prepared.error.message);
  }
  const ticket = prepared.value;
  const receipt = await journal.receipt(ticket);
  if (receipt.isOk() && receipt.value.status === 'pending' && !expired(ticket, host.now())) {
    const accepted = await journal.acceptChild(ctx, ticket, plan.current);
    if (accepted.isErr()) {
      throw spawnFailed(stepId, accepted.error.message);
    }
  }
  // The durable sweep was in place before acceptance. This wake only saves a round trip.
  void host.wake(threadId).catch(() => undefined);
  return waitForReply({
    ctx,
    journal,
    ticket,
    revision,
    stepId,
    now: host.now,
    current: plan.current,
  });
}

async function waitForReply({
  ctx,
  journal,
  ticket,
  revision,
  stepId,
  now,
  current,
}: {
  ctx: ContextImpl;
  journal: ContextInvocations;
  ticket: InvocationTicket;
  revision: string;
  stepId: string;
  now(): number;
  current(): boolean;
}): Promise<string> {
  let reported: InvocationReceipt['status'] | undefined;
  while (!ctx.aborted) {
    let result = await journal.receipt(ticket);
    if (!(await journal.canReceive(ctx, ticket)) || ctx.aborted) {
      break;
    }
    const overdue = expired(ticket, now());
    if (overdue && result.isOk() && result.value.status !== 'completed') {
      // A completion may have landed while the receipt read was in flight.
      result = await journal.withdraw(
        {
          ...ticket,
          until: undefined,
        },
        revision,
      );
      if (!(await journal.canReceive(ctx, ticket)) || ctx.aborted) {
        break;
      }
    }
    if (!current()) {
      throw spawnFailed(stepId, 'The context generation is no longer registered.');
    }
    if (result.isErr()) {
      throw spawnFailed(stepId, result.error.message);
    }
    const { status, text, completedAt } = result.value;
    if (status !== reported) {
      reportProgress(ctx, stepId, result.value);
      reported = status;
    }
    if (status === 'completed') {
      if (
        ticket.until !== undefined &&
        (completedAt === undefined || completedAt >= ticket.until)
      ) {
        throw spawnFailed(stepId, 'The context turn did not finish before its deadline.');
      }
      return text ?? '';
    }
    if (overdue) {
      throw spawnFailed(stepId, 'The context turn did not finish before its deadline.');
    }
    if (status === 'failed' || status === 'withdrawn') {
      throw spawnFailed(stepId, `The context turn ${status}.`);
    }
    const due = Math.min(ticket.until ?? Number.POSITIVE_INFINITY, now() + POLL_MS);
    const done = ctx.ledger?.parking.wait(ctx.currentDispatch()?.path, due);
    try {
      await sleep(Math.max(0, due - now()), ctx.abortSignal);
    } finally {
      done?.();
    }
  }
  throw new NoeticErrorImpl({
    kind: 'cancelled',
    reason: ctx.abortReason,
  });
}

function reportProgress(ctx: Context, stepId: string, receipt: InvocationReceipt): void {
  emitFrameworkEvent({
    broadcaster: getBroadcaster(ctx),
    agentName: ctx.harness.config.name,
    eventType: 'invocation_progress',
    data: {
      id: JSON.stringify([
        receipt.id,
        receipt.status,
      ]),
      invocationId: receipt.id,
      executionId: receipt.executionId,
      stepId,
      phase: receipt.status,
    },
  });
}

function inputItem(id: string, text: string): InputMessageItem {
  return {
    id: `${id}:input`,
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

function expired(ticket: InvocationTicket, now: number): boolean {
  return ticket.until !== undefined && ticket.until <= now;
}

function spawnFailed(stepId: string, message: string): NoeticErrorImpl {
  return new NoeticErrorImpl({
    kind: 'step_failed',
    stepId,
    cause: new Error(message),
    retriesExhausted: false,
  });
}
