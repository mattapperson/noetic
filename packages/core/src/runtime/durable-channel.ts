import type { Channel, Context } from '@noetic-tools/types';
import { Result } from 'better-result';
import type {
  ChannelAsk,
  ChannelAskOptions,
  ChannelError,
  ChannelPoll,
  ChannelReceipt,
  ChannelReply,
  ChannelRoute,
  ChannelSend,
  DurableChannelOptions,
} from './channel-contract';
import { channelIO, channelRefused, intakeIO } from './channel-contract';
import type { Entry } from './channel-mailbox';
import { awaitingIntake, ChannelMailbox } from './channel-mailbox';
import { NativeRequests } from './channel-requests';
import { ContextImpl, rootIdOf } from './context-impl';
import type { InvocationError, InvocationReceipt } from './durable/invocations';
import type { HoldHost } from './held-calls';

/**
 * @public Attach durable storage to a queue-mode channel. The queue's schema
 * and capacity govern admission. Live execution-scoped handles are unchanged.
 */
export class DurableChannel<T, R = unknown> {
  private readonly mailbox: ChannelMailbox<T, R>;
  private readonly requests: NativeRequests<T, R>;

  constructor(
    queue: Channel<T>,
    private readonly host: DurableChannelOptions<T, R>,
  ) {
    this.mailbox = new ChannelMailbox(queue, host);
    this.requests = new NativeRequests(host, this.mailbox, (claim, acceptedWins) =>
      this.withdraw(claim, acceptedWins),
    );
  }

  /** Register a host-authorized route. A version may never change its meaning. */
  publish(route: ChannelRoute): Promise<Result<ChannelRoute, ChannelError>> {
    return this.mailbox.publish(route);
  }

  /** Enqueue and journal dispatch in one write. Retries return the same receipt. */
  send(input: ChannelSend, ctx?: Context): Promise<Result<ChannelReceipt, ChannelError>> {
    if (ctx === undefined) {
      return this.mailbox.admit(input);
    }
    if (!(ctx instanceof ContextImpl) || ctx.ledger?.writerTerm === undefined) {
      return Promise.resolve(channelRefused('unsupported'));
    }
    if (ctx.aborted || ctx.threadId !== input.route.from || rootIdOf(ctx) !== input.executionId) {
      return Promise.resolve(channelRefused('denied'));
    }
    return this.mailbox.admit(input, undefined, ctx.writerGuard());
  }

  /**
   * Reserve and hold a call until its designated receiver supplies a terminal result.
   *
   * With `mode`, for a caller that keeps its own call open and asks again (a tool call
   * served to a coding agent): nothing is held, and it resolves at once. `poll` admits
   * the request the first time and then reads how it stands. `cancel` ends it, or keeps
   * it from being admitted later. A cancel that returns an error (a mailbox at
   * `maxReceipts` refuses it as `full`) has not taken effect.
   */
  ask(ctx: Context, input: ChannelAsk): Promise<Result<ChannelReply<R>, ChannelError>>;
  ask(
    ctx: Context,
    input: ChannelAsk,
    options: ChannelAskOptions,
  ): Promise<Result<ChannelPoll<R>, ChannelError>>;
  ask(
    ctx: Context,
    input: ChannelAsk,
    options?: ChannelAskOptions,
  ): Promise<Result<ChannelPoll<R>, ChannelError>> {
    const own = {
      ...input,
      route: {
        ...input.route,
      },
    };
    return options ? this.requests.poll(ctx, own, options) : this.requests.ask(ctx, own);
  }

  /**
   * True while a sweep has something left to do: a message to hand over, or a request
   * whose outcome is not delivered yet. A polled request counts until its caller's
   * execution has closed.
   */
  hasWork(): Promise<Result<boolean, ChannelError>> {
    return this.mailbox.hasWork();
  }

  /** Settle a request as the authenticated destination execution. */
  reply(ctx: Context, id: string, value: unknown): Promise<Result<ChannelReply<R>, ChannelError>> {
    return this.requests.reply(ctx, id, value);
  }

  /** Cancel a request after authenticating its caller. */
  cancel(id: string): Promise<Result<ChannelReply<R>, ChannelError>> {
    return this.requests.cancel(id);
  }

  /** Sweep deadlines and failed receivers and deliver terminal signals to the caller owner. */
  deliverReplies(harness: HoldHost): Promise<Result<number, ChannelError>> {
    return this.requests.deliverReplies(harness);
  }

  /**
   * Attempt one destination's oldest pending message. A lost lease never acks
   * on behalf of a newer claim. Repeated handoff recovers the recipient receipt.
   */
  dispatch(to: string): Promise<Result<ChannelReceipt | undefined, ChannelError>> {
    return Result.gen(async function* () {
      const claim = yield* Result.await(this.mailbox.claim(to));
      return claim ? this.dispatchClaim(claim) : Result.ok(undefined);
    }, this);
  }

  private dispatchClaim(claim: Entry<R>): Promise<Result<ChannelReceipt, ChannelError>> {
    return Result.gen(async function* () {
      if (claim.receipt.status === 'blocked') {
        return this.recoverBlocked(claim);
      }
      const { items } = claim;
      if (!items) {
        return channelRefused('busy');
      }
      const { route, receipt, fence } = claim;
      const ticket = {
        threadId: route.to,
        id: receipt.id,
        fence,
        until: claim.request
          ? Math.min(claim.until ?? Number.POSITIVE_INFINITY, claim.request.deadline)
          : claim.until,
      };
      if (!(yield* Result.await(this.allowed(route)))) {
        return this.withdraw(claim);
      }
      const started = yield* Result.await(this.mailbox.start(claim));
      const prepared = await intakeIO(() =>
        this.host.intake.prepare(ticket, route.revision, items),
      );
      if (prepared.isErr()) {
        return this.ack(claim, prepared);
      }
      const pending = prepared.value.status === 'pending';
      if (pending && !(yield* Result.await(this.allowed(route)))) {
        return this.withdraw(claim);
      }
      const guard = pending ? this.mailbox.intakeGuard(started) : undefined;
      return this.ack(started, await intakeIO(() => this.host.intake.accept(ticket, guard)));
    }, this);
  }

  /** Disable the route and settle queued work against the recipient's fence. */
  async revoke(route: ChannelRoute): Promise<Result<ChannelReceipt[], ChannelError>> {
    return Result.gen(async function* () {
      const pending = yield* Result.await(this.mailbox.revoke(route));
      return Result.all(await Promise.all(pending.map((entry) => this.withdraw(entry))));
    }, this);
  }

  /** Prune receipts after the last authorized replay. */
  prune(before: number): Promise<Result<number, ChannelError>> {
    return this.mailbox.prune(before);
  }

  /** Destinations with outstanding work, in admission order. */
  destinations(): Promise<Result<string[], ChannelError>> {
    return this.mailbox.destinations();
  }

  /** Keep the mailbox in sync with the recipient's definitive receipt. */
  private ack(
    claim: Entry<R>,
    result: Result<InvocationReceipt, InvocationError | ChannelError>,
    lookup = false,
  ): Promise<Result<ChannelReceipt, ChannelError>> {
    const { id } = claim.receipt;
    if (result.isErr()) {
      if (result.error.reason === 'retired' && claim.attempts === 0) {
        return this.mailbox.ack(claim, {
          id,
          status: 'withdrawn',
        });
      }
      const missing = result.error.reason === 'retired' || result.error.reason === 'missing';
      return Promise.resolve(lookup && missing ? Result.ok(claim.receipt) : channelRefused('busy'));
    }
    const { status, executionId } = result.value;
    if (status === 'pending') {
      return Promise.resolve(Result.ok(claim.receipt));
    }
    return this.mailbox.ack(
      claim,
      status === 'withdrawn'
        ? {
            id,
            status,
          }
        : {
            id,
            status: 'accepted',
            executionId,
          },
    );
  }

  private async allowed(route: ChannelRoute): Promise<Result<boolean, ChannelError>> {
    const enabled = await this.mailbox.enabled(route);
    return enabled.isOk() && enabled.value
      ? channelIO(() => this.host.allowed(route, 'intake'))
      : enabled;
  }

  private async recoverBlocked(claim: Entry<R>): Promise<Result<ChannelReceipt, ChannelError>> {
    const { id } = claim.receipt;
    const allowed = await this.allowed(claim.route);
    if (allowed.isErr()) {
      return Result.err(allowed.error);
    }
    if (!allowed.value) {
      return this.withdraw(claim);
    }
    const known = await intakeIO(() =>
      this.host.intake.receipt({
        threadId: claim.route.to,
        id,
      }),
    );
    return this.ack(claim, known, true);
  }

  private async withdraw(
    claim: Entry<R>,
    acceptedWins = true,
  ): Promise<Result<ChannelReceipt, ChannelError>> {
    const { receipt, route } = claim;
    const fence = await this.mailbox.fence(receipt.id);
    if (fence.isErr()) {
      return Result.err(fence.error);
    }
    if (!awaitingIntake(fence.value)) {
      return Result.ok(fence.value.receipt);
    }
    const withdrawn = await intakeIO(() =>
      this.host.intake.withdraw(
        {
          threadId: route.to,
          id: receipt.id,
          fence: fence.value.fence,
        },
        route.revision,
        acceptedWins,
      ),
    );
    return this.ack(fence.value, withdrawn);
  }
}
