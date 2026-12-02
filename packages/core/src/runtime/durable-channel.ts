import type { Channel, Context } from '@noetic-tools/types';
import { Result } from 'better-result';
import type {
  ChannelAsk,
  ChannelReceipt,
  ChannelReply,
  ChannelRoute,
  ChannelSend,
  DurableChannelOptions,
} from './channel-contract';
import { ChannelError, channelRefused } from './channel-contract';
import type { Entry } from './channel-mailbox';
import { awaitingIntake, ChannelMailbox } from './channel-mailbox';
import { NativeRequests } from './channel-requests';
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
  send(input: ChannelSend): Promise<Result<ChannelReceipt, ChannelError>> {
    return this.mailbox.admit(input);
  }

  /** Reserve and hold a call until its designated receiver supplies a terminal result. */
  ask(ctx: Context, input: ChannelAsk): Promise<Result<ChannelReply<R>, ChannelError>> {
    return this.requests.ask(ctx, input);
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
  async dispatch(to: string): Promise<Result<ChannelReceipt | undefined, ChannelError>> {
    const claimed = await this.mailbox.claim(to);
    if (claimed.isErr()) {
      return Result.err(claimed.error);
    }
    const claim = claimed.value;
    if (!claim) {
      return Result.ok(undefined);
    }
    if (claim.receipt.status === 'blocked') {
      return this.recoverBlocked(claim);
    }
    if (!claim.items) {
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
    if (!(await this.mailbox.enabled(route)) || !(await this.host.allowed(route, 'intake'))) {
      return this.withdraw(claim);
    }
    const prepared = await this.host.intake.prepare(ticket, route.revision, claim.items);
    if (prepared.isErr()) {
      return prepared.error.reason === 'retired'
        ? this.mailbox.ack(claim, {
            id: receipt.id,
            status: 'withdrawn',
          })
        : channelRefused('busy');
    }
    if (prepared.value.status === 'pending' && !(await this.host.allowed(route, 'intake'))) {
      return this.withdraw(claim);
    }
    if (prepared.value.status === 'pending' && !(await this.mailbox.canAccept(claim))) {
      // A replaced claim may not withdraw on behalf of a live successor.
      if (await this.mailbox.enabled(route)) {
        return channelRefused('stale');
      }
      return this.withdraw(claim);
    }
    const accepted = await this.accept(ticket);
    if (accepted.isErr()) {
      return channelRefused('busy');
    }
    return this.mailbox.ack(
      claim,
      accepted.value.status === 'withdrawn'
        ? {
            id: receipt.id,
            status: 'withdrawn',
          }
        : {
            id: receipt.id,
            status: 'accepted',
            executionId: accepted.value.executionId,
          },
    );
  }

  /** Disable the route and settle queued work against the recipient's fence. */
  async revoke(route: ChannelRoute): Promise<Result<ChannelReceipt[], ChannelError>> {
    const pending = await this.mailbox.revoke(route);
    if (pending.isErr()) {
      return Result.err(pending.error);
    }
    return Result.all(await Promise.all(pending.value.map((entry) => this.withdraw(entry))));
  }

  /** Prune receipts after the last authorized replay. */
  prune(before: number): Promise<Result<number, ChannelError>> {
    return this.mailbox.prune(before);
  }

  /** Destinations with outstanding work, in admission order. */
  destinations(): Promise<string[]> {
    return this.mailbox.destinations();
  }

  private async accept(ticket: Parameters<DurableChannelOptions<T, R>['intake']['accept']>[0]) {
    const accepted = await Result.tryPromise({
      try: () => this.host.intake.accept(ticket),
      catch: () =>
        new ChannelError({
          reason: 'busy',
          message: 'Intake needs recovery.',
        }),
    });
    return accepted.isErr() ? accepted : accepted.value;
  }

  private async recoverBlocked(claim: Entry<T, R>): Promise<Result<ChannelReceipt, ChannelError>> {
    const { id } = claim.receipt;
    if (
      !(await this.mailbox.enabled(claim.route)) ||
      !(await this.host.allowed(claim.route, 'intake'))
    ) {
      return this.withdraw(claim);
    }
    const known = await this.host.intake.receipt({
      threadId: claim.route.to,
      id,
    });
    if (known.isErr() || known.value.status === 'pending') {
      return Result.ok(claim.receipt);
    }
    return this.mailbox.ack(
      claim,
      known.value.status === 'withdrawn'
        ? {
            id,
            status: 'withdrawn',
          }
        : {
            id,
            status: 'accepted',
            executionId: known.value.executionId,
          },
    );
  }

  private async withdraw(
    claim: Entry<T, R>,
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
    const withdrawn = await this.host.intake.withdraw(
      {
        threadId: route.to,
        id: receipt.id,
        fence: fence.value.fence,
      },
      route.revision,
      acceptedWins,
    );
    if (withdrawn.isErr()) {
      return withdrawn.error.reason === 'retired'
        ? this.mailbox.ack(fence.value, {
            id: receipt.id,
            status: 'withdrawn',
          })
        : channelRefused('busy');
    }
    return this.mailbox.ack(
      fence.value,
      withdrawn.value.status === 'withdrawn'
        ? {
            id: receipt.id,
            status: 'withdrawn',
          }
        : {
            id: receipt.id,
            status: 'accepted',
            executionId: withdrawn.value.executionId,
          },
    );
  }
}
