import type { Context, StorageGuard } from '@noetic-tools/types';
import { frameworkCast, NoeticErrorImpl } from '@noetic-tools/types';
import { Result } from 'better-result';
import type {
  ChannelAsk,
  ChannelAskOptions,
  ChannelError,
  ChannelPoll,
  ChannelReceipt,
  ChannelReply,
  ChannelRequests,
  DurableChannelOptions,
} from './channel-contract';
import { channelIO, channelRefused, intakeIO, jsonPayload } from './channel-contract';
import type { ChannelMailbox, Entry, Request } from './channel-mailbox';
import { awaitingIntake, replace, stored } from './channel-mailbox';
import { ContextImpl, rootIdOf } from './context-impl';
import type { StepLedger } from './durable/step-ledger';
import type { HoldHost } from './held-calls';
import { heldCallsOf, holdAndWait } from './held-calls';

/** An execution with a ledger. */
type LedgeredCaller = ContextImpl & {
  readonly ledger: StepLedger;
};

/** A durable root execution inside a step that runs its own code or a model. */
type NativeCaller = LedgeredCaller;

/** What `ask` works with once the caller has been checked. */
interface AcceptedAsk<R> {
  caller: NativeCaller;
  harness: HoldHost;
  requests: ChannelRequests<R>;
  threadId: string;
}

export class NativeRequests<T, R> {
  private readonly now: () => number;

  constructor(
    private readonly host: DurableChannelOptions<T, R>,
    private readonly mailbox: ChannelMailbox<T, R>,
    private readonly withdraw: (
      claim: Entry<R>,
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
    const accepted = this.acceptAsk(ctx, input);
    if (accepted.isErr()) {
      return Result.err(accepted.error);
    }
    const { caller, harness, requests, threadId } = accepted.value;
    const wake = await channelIO(() => requests.ensureCallerWake(threadId));
    if (wake.isErr()) {
      return Result.err(wake.error);
    }
    if (!wake.value) {
      return channelRefused('wake');
    }
    await caller.ledger.verifyHeld();
    const writer = caller.writerGuard();
    const admitted = await this.mailbox.admit(
      input,
      {
        caller: {
          threadId,
          executionId: caller.id,
        },
        deadline: input.deadline,
        ready: false,
      },
      writer,
    );
    if (admitted.isErr()) {
      return Result.err(admitted.error);
    }
    const { id } = admitted.value;
    const answer = await holdAndWait({
      ctx: caller,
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
      opened: () => this.publishReady(caller, id, writer),
      announce: false,
    });
    if (!answer.resolution) {
      return channelRefused('stale');
    }
    const entry = await this.mailbox.find(id);
    if (entry.isErr()) {
      return Result.err(entry.error);
    }
    const terminal = entry.value?.request?.terminal;
    if (!entry.value || !terminal) {
      return channelRefused('stale');
    }
    return this.readTerminal(caller, entry.value, terminal);
  }

  /**
   * Admit a request, or read how it stands, for a caller that keeps its own call open
   * elsewhere (an agent's tool call, say). Its call id is how it comes back, so there is
   * no hold to install and the recipient may see the request at once.
   */
  async poll(
    ctx: Context,
    input: ChannelAsk,
    { mode }: ChannelAskOptions,
  ): Promise<Result<ChannelPoll<R>, ChannelError>> {
    if (
      !(ctx instanceof ContextImpl) ||
      !isLedgered(ctx) ||
      !this.host.requests ||
      !this.host.storage.swapGuarded
    ) {
      return channelRefused('unsupported');
    }
    if (ctx.aborted || ctx.threadId !== input.route.from || rootIdOf(ctx) !== input.executionId) {
      return channelRefused('denied');
    }
    await ctx.ledger.verifyHeld();
    const admitted = await this.mailbox.admit(
      input,
      {
        caller: {
          threadId: ctx.threadId,
          executionId: input.executionId,
        },
        deadline: input.deadline,
        poll: true,
        ready: true,
        ...(mode === 'cancel'
          ? {
              terminal: {
                status: 'cancelled',
              },
            }
          : {}),
      },
      ctx.writerGuard(),
    );
    if (admitted.isErr()) {
      return admitted.error.reason === 'stale' && input.deadline <= this.now()
        ? Result.ok({
            status: 'expired',
          })
        : Result.err(admitted.error);
    }
    return this.readPoll(ctx, admitted.value.id);
  }

  private async readPoll(
    caller: LedgeredCaller,
    id: string,
  ): Promise<Result<ChannelPoll<R>, ChannelError>> {
    const found = await this.mailbox.find(id);
    if (found.isErr()) {
      return Result.err(found.error);
    }
    let entry = found.value;
    if (entry?.request && !entry.request.terminal && entry.request.deadline <= this.now()) {
      const settled = await this.settled(id, {
        status: 'expired',
      });
      if (settled.isErr()) {
        return Result.err(settled.error);
      }
      entry = settled.value;
    }
    if (!entry?.request) {
      return channelRefused('stale');
    }
    const { terminal } = entry.request;
    return terminal
      ? this.readTerminal(caller, entry, terminal)
      : Result.ok({
          status: 'pending',
        });
  }

  /** Settle a request, and read the entry back: another outcome can have come first. */
  private async settled(
    id: string,
    terminal: ChannelReply<R>,
  ): Promise<Result<Entry<R> | undefined, ChannelError>> {
    const settled = await this.mailbox.settle(id, terminal);
    return settled.isErr() && settled.error.reason !== 'stale'
      ? Result.err(settled.error)
      : this.mailbox.find(id);
  }

  /** A terminal outcome as its caller may see it: access to a reply is checked at each read. */
  private async readTerminal(
    caller: LedgeredCaller,
    entry: Entry<R>,
    terminal: ChannelReply<R>,
  ): Promise<Result<ChannelReply<R>, ChannelError>> {
    if (terminal.status !== 'reply') {
      return Result.ok(terminal);
    }
    const enabled = await this.mailbox.enabled(entry.route);
    if (enabled.isErr()) {
      return Result.err(enabled.error);
    }
    const allowed = enabled.value
      ? await channelIO(() => this.host.allowed(entry.route, 'readReply'))
      : enabled;
    let current = allowed;
    if (allowed.isOk() && allowed.value) {
      await caller.ledger.verifyHeld();
      current = await this.mailbox.enabled(entry.route);
    }
    if (caller.aborted) {
      return channelRefused('stale');
    }
    return current.map((yes) =>
      yes
        ? terminal
        : {
            status: 'revoked',
          },
    );
  }

  /** Check that this execution can hold a call and wait here for the reply. */
  private acceptAsk(ctx: Context, input: ChannelAsk): Result<AcceptedAsk<R>, ChannelError> {
    const requests = this.host.requests;
    const harness = frameworkCast<HoldHost>(ctx.harness);
    const threadId = harness.heldThreadOf?.(ctx);
    if (
      !requests ||
      !this.host.storage.swapGuarded ||
      !threadId ||
      !isNativeCaller(ctx) ||
      ctx.ledger.writerTerm === undefined ||
      !harness.config.storage?.swap ||
      threadId !== input.route.from ||
      ctx.id !== input.executionId
    ) {
      return channelRefused('unsupported');
    }
    if (threadId === input.route.to) {
      return channelRefused('cycle');
    }
    return Result.ok({
      caller: ctx,
      harness,
      requests,
      threadId,
    });
  }

  /** Let the recipient see a request once its hold is on record. */
  private async publishReady(
    caller: NativeCaller,
    id: string,
    writer: StorageGuard,
  ): Promise<void> {
    await caller.ledger.verifyHeld();
    const ready = await this.mailbox.markReady(id, writer);
    if (ready.isErr()) {
      throw new NoeticErrorImpl({
        kind: 'ledger_write_failed',
        executionId: caller.id,
        path: 'channel.ask',
        cause: ready.error,
      });
    }
  }

  /** Settle a request from the authenticated destination execution. */
  async reply(
    ctx: Context,
    id: string,
    value: unknown,
  ): Promise<Result<ChannelReply<R>, ChannelError>> {
    if (!isNativeCaller(ctx) || !this.host.requests || !this.host.storage.swapGuarded) {
      return channelRefused('unsupported');
    }
    const box = await this.mailbox.read();
    if (box.isErr()) {
      return Result.err(box.error);
    }
    const entry = box.value.entries.find((row) => row.receipt.id === id);
    if (!entry?.request || ctx.threadId !== entry.route.to) {
      return channelRefused('denied');
    }
    const recipient = await intakeIO(() =>
      this.host.intake.receipt({
        threadId: ctx.threadId,
        id,
      }),
    );
    if (recipient.isErr()) {
      return channelRefused(
        recipient.error.reason === 'busy' || recipient.error.reason === 'unavailable'
          ? 'busy'
          : 'denied',
      );
    }
    if (recipient.value.status !== 'running' || recipient.value.executionId !== ctx.id) {
      return channelRefused('denied');
    }
    const allowed = await channelIO(() => this.host.allowed(entry.route, 'reply'));
    if (allowed.isErr()) {
      return Result.err(allowed.error);
    }
    if (!allowed.value) {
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
      {
        route: entry.route,
        writer: ctx.writerGuard(),
      },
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
    const box = await this.mailbox.read();
    if (box.isErr()) {
      return Result.err(box.error);
    }
    let delivered = 0;
    let failure: ChannelError | undefined;
    for (const stale of box.value.entries) {
      if (!stale.request) {
        continue;
      }
      const advanced = stale.request.terminal
        ? Result.ok(stale)
        : await this.advance(harness, stale, stale.request);
      if (advanced.isErr()) {
        failure ??= advanced.error;
        continue;
      }
      const row = advanced.value;
      const request = row?.request;
      if (!row || !request?.terminal) {
        continue;
      }
      const stopped = await this.stopIntake(row, request.terminal);
      const sent = await this.deliver(harness, requests, row, request, stopped.isOk());
      if (stopped.isErr()) {
        failure ??= stopped.error;
      }
      if (sent.isErr()) {
        failure ??= sent.error;
      } else if (sent.value) {
        delivered += 1;
      }
    }
    return failure ? Result.err(failure) : Result.ok(delivered);
  }

  /** A terminal request can still have a pending handoff. Settle both owners independently. */
  private async stopIntake(
    row: Entry<R>,
    terminal: ChannelReply<R>,
  ): Promise<Result<unknown, ChannelError>> {
    if (awaitingIntake(row)) {
      return this.withdraw(row, false);
    }
    if (
      row.receipt.status === 'accepted' &&
      (terminal.status === 'expired' ||
        terminal.status === 'revoked' ||
        terminal.status === 'cancelled')
    ) {
      const stopped = await intakeIO(() =>
        this.host.intake.withdraw(
          {
            threadId: row.route.to,
            id: row.receipt.id,
            fence: row.fence + 1,
          },
          row.route.revision,
        ),
      );
      if (
        stopped.isErr() &&
        stopped.error.reason !== 'retired' &&
        stopped.error.reason !== 'missing'
      ) {
        return channelRefused('busy');
      }
    }
    return Result.ok(undefined);
  }

  private deliver(
    harness: HoldHost,
    requests: ChannelRequests<R>,
    row: Entry<R>,
    request: Request<R>,
    stopped: boolean,
  ): Promise<Result<boolean, ChannelError>> {
    return Result.gen(async function* () {
      if (request.delivered) {
        return Result.ok(false);
      }
      const { id } = row.receipt;
      const { threadId, executionId } = request.caller;
      const closed = () => channelIO(() => requests.callerClosed(threadId, executionId));
      const hold = request.poll
        ? undefined
        : yield* Result.await(channelIO(() => heldCallsOf(harness).load(executionId, id)));
      if (hold?.private && hold.argsHash === id) {
        if (!(yield* Result.await(channelIO(() => requests.ensureCallerWake(threadId))))) {
          return Result.ok(false);
        }
        const signal = await sendReplySignal(harness, {
          executionId,
          threadId,
          id,
        });
        if (signal.isErr() && !(yield* Result.await(closed()))) {
          return Result.ok(false);
        }
      } else if (!(yield* Result.await(closed()))) {
        return Result.ok(false);
      }
      if (!stopped) {
        // The caller can resume, but pruning must wait for the recipient's stop.
        return Result.ok(false);
      }
      return this.mailbox.edit((box) => {
        const current = box.entries.find((entry) => entry.receipt.id === id);
        if (!current?.request?.terminal) {
          return channelRefused('stale');
        }
        if (current.request.delivered) {
          return stored(box, false);
        }
        return stored(
          replace(box, current, {
            ...current,
            request: {
              ...current.request,
              delivered: true,
            },
          }),
          true,
        );
      });
    }, this);
  }

  /**
   * Move an open request on, and resolve its entry once that settled it. A sweep can
   * publish readiness from the held ledger even if the caller died.
   */
  private advance(
    harness: HoldHost,
    row: Entry<R>,
    { deadline, caller, ready }: Request<R>,
  ): Promise<Result<Entry<R> | undefined, ChannelError>> {
    return Result.gen(async function* () {
      const {
        route,
        receipt: { id, status },
      } = row;
      if (deadline <= this.now()) {
        return this.settled(id, {
          status: 'expired',
        });
      }
      const requests = this.host.requests;
      if (
        requests &&
        (yield* Result.await(
          channelIO(() => requests.callerClosed(caller.threadId, caller.executionId)),
        ))
      ) {
        return this.settled(id, {
          status: 'cancelled',
        });
      }
      if (
        !(yield* Result.await(this.mailbox.enabled(route))) ||
        !(yield* Result.await(channelIO(() => this.host.allowed(route, 'intake'))))
      ) {
        return this.settled(id, {
          status: 'revoked',
        });
      }
      if (!ready) {
        const hold = yield* Result.await(
          channelIO(() => heldCallsOf(harness).load(caller.executionId, id)),
        );
        if (hold?.private && hold.argsHash === id) {
          yield* Result.await(this.mailbox.markReady(id));
        }
      } else if (status === 'accepted') {
        const child = await intakeIO(() =>
          this.host.intake.receipt({
            threadId: route.to,
            id,
          }),
        );
        if (child.isErr() && child.error.reason !== 'retired' && child.error.reason !== 'missing') {
          return channelRefused('busy');
        }
        if (
          child.isErr() ||
          [
            'failed',
            'completed',
            'withdrawn',
          ].includes(child.value.status)
        ) {
          return this.settled(id, {
            status: 'failed',
          });
        }
      }
      return Result.ok(undefined);
    }, this);
  }
}

/** True for a context whose ledger is written under a lease. */
function isLedgered(ctx: ContextImpl): ctx is LedgeredCaller {
  return ctx.ledger?.writerTerm !== undefined;
}

function isNativeCaller(ctx: Context): ctx is NativeCaller {
  if (!(ctx instanceof ContextImpl) || !ctx.ledger || ctx.parent) {
    return false;
  }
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
  return channelIO(async () => {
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
  });
}
