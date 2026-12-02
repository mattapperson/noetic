import type { Context } from '@noetic-tools/types';
import { frameworkCast, NoeticErrorImpl } from '@noetic-tools/types';
import { Result } from 'better-result';
import type {
  ChannelAsk,
  ChannelReceipt,
  ChannelReply,
  DurableChannelOptions,
} from './channel-contract';
import { ChannelError, channelRefused, jsonPayload } from './channel-contract';
import type { ChannelMailbox, Entry, Request } from './channel-mailbox';
import { awaitingIntake, replace, stored } from './channel-mailbox';
import { ContextImpl } from './context-impl';
import type { HoldHost } from './held-calls';
import { heldCallsOf, holdAndWait } from './held-calls';

export class NativeRequests<T, R> {
  private readonly now: () => number;

  constructor(
    private readonly host: DurableChannelOptions<T, R>,
    private readonly mailbox: ChannelMailbox<T, R>,
    private readonly withdraw: (
      claim: Entry<T, R>,
      acceptedWins: boolean,
    ) => Promise<Result<ChannelReceipt, ChannelError>>,
  ) {
    this.now = host.now ?? Date.now;
  }

  /**
   * Reserve a native request, then install its hold before publishing readiness.
   * A recovered caller repeats both writes against the same call identity.
   */
  async ask(ctx: Context, input: ChannelAsk): Promise<Result<ChannelReply<R>, ChannelError>> {
    const requests = this.host.requests;
    const harness = frameworkCast<HoldHost>(ctx.harness);
    const threadId = harness.heldThreadOf?.(ctx);
    if (
      !requests ||
      !threadId ||
      !(ctx instanceof ContextImpl) ||
      ctx.parent ||
      ctx.ledger?.writerTerm === undefined ||
      !nativeCall(ctx) ||
      !harness.config.storage?.swap ||
      threadId !== input.route.from ||
      ctx.id !== input.executionId
    ) {
      return channelRefused('unsupported');
    }
    if (threadId === input.route.to) {
      return channelRefused('cycle');
    }
    if (!(await requests.ensureCallerWake(threadId))) {
      return channelRefused('wake');
    }
    await ctx.ledger.verifyHeld();
    const admitted = await this.mailbox.admit(input, {
      caller: {
        threadId,
        executionId: ctx.id,
      },
      deadline: input.deadline,
      ready: false,
    });
    if (admitted.isErr()) {
      return Result.err(admitted.error);
    }
    const { id } = admitted.value;
    const answer = await holdAndWait({
      ctx,
      harness,
      record: {
        callId: id,
        argsHash: id,
        reason: 'result',
        private: true,
        name: 'channel.ask',
        args: {
          id,
        },
      },
      keepAnswer: true,
      opened: async () => {
        await ctx.ledger?.verifyHeld();
        const ready = await Result.tryPromise({
          try: () => this.mailbox.markReady(id),
          catch: () =>
            new ChannelError({
              reason: 'busy',
              message: 'Request readiness needs recovery.',
            }),
        });
        const failure = ready.isErr()
          ? ready.error
          : ready.value.isErr()
            ? ready.value.error
            : undefined;
        if (failure) {
          throw new NoeticErrorImpl({
            kind: 'ledger_write_failed',
            executionId: ctx.id,
            path: 'channel.ask',
            cause: failure,
          });
        }
      },
      announce: false,
    });
    if (!answer.resolution) {
      return channelRefused('stale');
    }
    const entry = (await this.mailbox.read()).entries.find((row) => row.receipt.id === id);
    const terminal = entry?.request?.terminal;
    if (!entry || !terminal) {
      return channelRefused('stale');
    }
    if (
      terminal.status === 'reply' &&
      (!(await this.mailbox.enabled(entry.route)) ||
        !(await this.host.allowed(entry.route, 'readReply')))
    ) {
      return Result.ok({
        status: 'revoked',
      });
    }
    return Result.ok(terminal);
  }

  /** Settle a request from the authenticated destination execution. */
  async reply(
    ctx: Context,
    id: string,
    value: unknown,
  ): Promise<Result<ChannelReply<R>, ChannelError>> {
    if (
      !(ctx instanceof ContextImpl) ||
      !ctx.ledger ||
      ctx.parent ||
      !nativeCall(ctx) ||
      !this.host.requests
    ) {
      return channelRefused('unsupported');
    }
    const entry = (await this.mailbox.read()).entries.find((row) => row.receipt.id === id);
    if (!entry?.request || ctx.threadId !== entry.route.to) {
      return channelRefused('denied');
    }
    const recipient = await this.host.intake.receipt({
      threadId: ctx.threadId,
      id,
    });
    if (
      recipient.isErr() ||
      recipient.value.status !== 'running' ||
      recipient.value.executionId !== ctx.id
    ) {
      return channelRefused('denied');
    }
    if (!(await this.host.allowed(entry.route, 'reply'))) {
      return channelRefused('denied');
    }
    const parsed = await this.host.requests.reply.safeParseAsync(value);
    if (!parsed.success) {
      return channelRefused('payload');
    }
    const payload = jsonPayload(parsed.data, this.host.maxPayloadBytes);
    if (payload.isErr()) {
      return Result.err(payload.error);
    }
    await ctx.ledger.verifyHeld();
    return this.mailbox.settle(
      id,
      {
        status: 'reply',
        value: payload.value,
      },
      entry.route,
    );
  }

  /** Settle a native request after authenticating the caller. */
  cancel(id: string): Promise<Result<ChannelReply<R>, ChannelError>> {
    return this.mailbox.settle(id, {
      status: 'cancelled',
    });
  }

  /**
   * Sweep deadlines and failed receivers, then deliver each terminal signal.
   * The hold stores only an acknowledgment, so replay checks reply access again.
   */
  async deliverReplies(harness: HoldHost): Promise<Result<number, ChannelError>> {
    const requests = this.host.requests;
    if (!requests || !harness.answerHeld || !harness.config.storage?.swap) {
      return channelRefused('unsupported');
    }
    let delivered = 0;
    for (const row of (await this.mailbox.read()).entries) {
      const request = row.request;
      if (!request) {
        continue;
      }
      const id = row.receipt.id;
      if (!request.terminal) {
        await this.advance(harness, row, request);
        continue;
      }
      if (awaitingIntake(row)) {
        await this.withdraw(row, false);
      } else if (
        row.receipt.status === 'accepted' &&
        [
          'expired',
          'revoked',
          'cancelled',
        ].includes(request.terminal.status)
      ) {
        await this.host.intake.withdraw(
          {
            threadId: row.route.to,
            id,
            fence: row.fence + 1,
          },
          row.route.revision,
        );
      }
      if (request.delivered) {
        continue;
      }
      const { threadId, executionId } = request.caller;
      const hold = await heldCallsOf(harness).load(executionId, id);
      if (hold?.private && hold.argsHash === id) {
        if (!(await requests.ensureCallerWake(threadId))) {
          continue;
        }
        const signal = await sendReplySignal(harness, {
          executionId,
          threadId,
          id,
        });
        if (signal.isErr() && !(await requests.callerClosed(threadId, executionId))) {
          continue;
        }
      } else if (!(await requests.callerClosed(threadId, executionId))) {
        continue;
      }
      const ack = await this.mailbox.edit((box) => {
        const current = box.entries.find((entry) => entry.receipt.id === id);
        if (!current?.request?.terminal) {
          return channelRefused('stale');
        }
        const next: Entry<T, R> = {
          ...current,
          request: {
            ...current.request,
            delivered: true,
          },
        };
        return stored(replace(box, current, next), true);
      });
      if (ack.isOk()) {
        delivered += 1;
      }
    }
    return Result.ok(delivered);
  }
  /** A sweep can publish readiness from the held ledger even if the caller died. */
  private async advance(
    harness: HoldHost,
    row: Entry<T, R>,
    { deadline, caller, ready }: Request<R>,
  ): Promise<void> {
    const {
      route,
      receipt: { id, status },
    } = row;
    if (deadline <= this.now()) {
      await this.mailbox.settle(id, {
        status: 'expired',
      });
      return;
    }
    if (!(await this.mailbox.enabled(route)) || !(await this.host.allowed(route, 'intake'))) {
      await this.mailbox.settle(id, {
        status: 'revoked',
      });
      return;
    }
    if (!ready) {
      const hold = await heldCallsOf(harness).load(caller.executionId, id);
      if (hold?.private && hold.argsHash === id) {
        await this.mailbox.markReady(id);
      }
      return;
    }
    if (status === 'accepted') {
      const child = await this.host.intake.receipt({
        threadId: route.to,
        id,
      });
      if (
        child.isOk() &&
        [
          'failed',
          'completed',
          'withdrawn',
        ].includes(child.value.status)
      ) {
        await this.mailbox.settle(id, {
          status: 'failed',
        });
      }
    }
  }
}

function nativeCall(ctx: ContextImpl): boolean {
  const kind = ctx.currentKind();
  return ctx.currentDispatch() !== undefined && (kind === 'runCode' || kind === 'callModel');
}

async function sendReplySignal(
  harness: HoldHost,
  {
    executionId,
    threadId,
    id,
  }: {
    executionId: string;
    threadId: string;
    id: string;
  },
): Promise<Result<void, ChannelError>> {
  return Result.tryPromise({
    try: async () => {
      await harness.answerHeld?.({
        executionId,
        threadId,
        callId: id,
        argsHash: id,
        resolution: {
          output: id,
        },
        durableWake: true,
      });
    },
    catch: () =>
      new ChannelError({
        reason: 'wake',
        message: 'Caller wake needs repair.',
      }),
  });
}
