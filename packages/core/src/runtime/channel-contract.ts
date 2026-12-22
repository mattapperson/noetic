import type { Item, StorageAdapter } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { Panic, Result, TaggedError } from 'better-result';
import type { ZodType } from 'zod';
import { z } from 'zod';
import type { ContextInvocations, InvocationError, InvocationReceipt } from './durable/invocations';

type TurnIntake = Pick<ContextInvocations, 'prepare' | 'accept' | 'withdraw' | 'receipt'>;

/** @public A route names exactly one recipient entry at one revision. */
export interface ChannelRoute {
  id: string;
  version: string;
  from: string;
  to: string;
  /** Identifies the compiled destination entry, including its flow revision. */
  revision: string;
}

/** @public Host-verified origin and the issuing turn's stable call identity. */
export interface ChannelSend {
  route: ChannelRoute;
  executionId: string;
  callId: string;
  issuedAt: number;
  payload: unknown;
}

/** @public A checked message handed to the destination as typed Items. */
export interface ChannelEnvelope<T> {
  id: string;
  route: ChannelRoute;
  payload: T;
}

/** @public The mailbox's receipt, free of payload and credentials. */
export interface ChannelReceipt {
  id: string;
  status: 'pending' | 'accepted' | 'withdrawn' | 'blocked';
  executionId?: string;
}

/** @public A refused mailbox operation. */
export class ChannelError extends TaggedError('ChannelError')<{
  reason: 'unsupported' | 'wake' | 'full' | 'payload' | 'denied' | 'stale' | 'busy' | 'cycle';
  message: string;
}> {}

/** @public Host contracts for a durable queue. Use one owner for storage and intake. */
export interface DurableChannelOptions<T, R = unknown> {
  /** An opaque mailbox identity scoped to its owning thread. */
  owner: string;
  storage: StorageAdapter;
  intake: TurnIntake;
  /** Register or repair a persistent sweep before returning true, including when empty. */
  ensureWake(): Promise<boolean>;
  /** The host checks identity, authority, and whether the pinned entry and its grants are runnable. */
  allowed(
    route: ChannelRoute,
    action: 'publish' | 'send' | 'intake' | 'reply' | 'readReply',
  ): Promise<boolean>;
  /** Wrap validated data in destination Items, preserving the authenticated origin. */
  items(message: ChannelEnvelope<T>): readonly Item[];
  now?: () => number;
  leaseMs: number;
  maxAttempts: number;
  maxPayloadBytes: number;
  /**
   * The most receipts kept at once. A message sent with a `ctx` keeps its receipt until
   * that execution closes, so allow for all that open executions can send.
   */
  maxReceipts: number;
  requests?: ChannelRequests<R>;
}

/** @public An ask reserves a mailbox slot until a terminal outcome. */
export interface ChannelAsk extends ChannelSend {
  deadline: number;
}

/** @public The caller's terminal outcome. Reply data is checked when read. */
export type ChannelReply<R> =
  | {
      status: 'reply';
      value: R;
    }
  | {
      status: 'expired' | 'cancelled' | 'failed' | 'revoked';
    };

/**
 * @public How a caller that keeps its own call open asks: `poll` admits the request, or
 * reads how it stands; `cancel` ends it, or keeps it from ever being admitted.
 */
export interface ChannelAskOptions {
  mode: 'poll' | 'cancel';
}

/** @public Where a polled ask stands. */
export type ChannelPoll<R> =
  | ChannelReply<R>
  | {
      status: 'pending';
    };

/** @public Host policy for native request and reply on a durable mailbox. */
export interface ChannelRequests<R> {
  reply: ZodType<R>;
  maxOutstanding: number;
  /** Check that the destination can run without a gate or turn held by this caller. */
  independent(route: ChannelRoute, callerThread: string): Promise<boolean>;
  /** Register a persistent sweep of runnable replies on the caller's owner. */
  ensureCallerWake(threadId: string): Promise<boolean>;
  /** Confirm an execution is irreversibly closed, even if no hold is left. */
  callerClosed(threadId: string, executionId: string): Promise<boolean>;
}

export function channelRefused(reason: ChannelError['reason']): Result<never, ChannelError> {
  return Result.err(
    new ChannelError({
      reason,
      message: 'Durable channel: ' + reason,
    }),
  );
}

export function jsonPayload<T>(value: T, limit: number): Result<T, ChannelError> {
  return Result.gen(function* () {
    const text = yield* Result.try({
      try: () => JSON.stringify(value),
      catch: () =>
        new ChannelError({
          reason: 'payload',
          message: 'Channel payload must be JSON.',
        }),
    });
    if (
      text === undefined ||
      new TextEncoder().encode(text).length > limit ||
      !z.json().safeParse(value).success
    ) {
      yield* new ChannelError({
        reason: 'payload',
        message: 'Channel payload exceeds its limit.',
      });
    }
    return Result.ok(frameworkCast<T>(JSON.parse(text)));
  });
}

/** Storage and intake can fail after committing. Keep that work available for replay. */
export function channelIO<T>(run: () => Promise<T>): Promise<Result<T, ChannelError>> {
  return Result.tryPromise({
    try: run,
    catch: (error) => {
      if (Panic.is(error)) {
        throw error;
      }
      return new ChannelError({
        reason: 'busy',
        message: 'Durable channel needs recovery.',
      });
    },
  });
}

/** Keep definitive intake failures distinct from an I/O failure. */
export async function intakeIO(run: () => Promise<Result<InvocationReceipt, InvocationError>>) {
  const result = await channelIO(run);
  return result.isErr() ? result : result.value;
}
