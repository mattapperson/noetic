/**
 * The messages sent into a turn while its ACP step runs (spec 27 § Messages for
 * a running step). Each goes to the agent as it arrives and leaves the thread's
 * queue once the agent's turn took it; one it did not take stays queued, and
 * runs as the thread's next turn.
 */

import type {
  AcpContentBlock,
  AcpSession,
  AcpTurnSteer,
  Context,
  ContextData,
  ContextLayer,
  Item,
} from '@noetic-tools/types';
import type { SteerInbox } from '../runtime/steer-inbox';
import { openSteerInbox } from '../runtime/steer-inbox';
import { errorMessage } from '../util/error-message';
import type { AcpEventBridge } from './acp-events';
import { abortSignalOf } from './typeguards';

interface AcpSteersOpts {
  ctx: Context<ContextData>;
  layers: ContextLayer[] | undefined;
  session: AcpSession;
  bridge: AcpEventBridge;
}

/** One turn's steers: `start()` once it runs, `finish()` once it answered, `stop()` in any case. */
export class AcpSteers {
  private readonly unsubscribe: () => void;
  private readonly signal: AbortSignal | undefined;
  /** Steers the turn that is running, and no other. */
  private steer?: AcpTurnSteer;
  /** Settles, never rejects, once what was queued has been offered. */
  private work: Promise<void> = Promise.resolve();
  private isBusy = false;
  private hasMore = false;
  private isOver = false;
  private readonly stopped = Promise.withResolvers<void>();

  private constructor(
    private readonly opts: AcpSteersOpts,
    private readonly inbox: SteerInbox,
  ) {
    this.unsubscribe = inbox.subscribe(() => this.offer());
    this.signal = abortSignalOf(opts.ctx);
    this.signal?.addEventListener('abort', this.stop);
    if (this.signal?.aborted) {
      this.stop();
    }
  }

  /** Undefined outside a session. The step holds the turn's steers (`holdSteers`). */
  static open(opts: AcpSteersOpts): AcpSteers | undefined {
    const { ctx, layers, bridge } = opts;
    const inbox = openSteerInbox({
      ctx,
      layers: layers ?? [],
      harness: ctx.harness,
      emit: (eventType, data) => bridge.framework(eventType, data),
      inConversation: (itemId) =>
        ctx.itemLog.items.some((item) => 'id' in item && item.id === itemId),
    });
    return inbox && new AcpSteers(opts, inbox);
  }

  /** A turn is running: offer `steer` what is queued, and what comes. */
  start(steer: AcpTurnSteer): void {
    if (!this.opts.session.steerable) {
      return;
    }
    this.steer = steer;
    this.offer();
  }

  /** The turn answered. Waits until the agent has said what became of the steers it was sent. */
  async finish(): Promise<void> {
    await Promise.race([
      this.work,
      this.stopped.promise,
    ]);
    this.stop();
  }

  /** Offer nothing more; a steer still unanswered stays queued. */
  readonly stop = (): void => {
    if (this.isOver) {
      return;
    }
    this.isOver = true;
    this.unsubscribe();
    this.signal?.removeEventListener('abort', this.stop);
    this.stopped.resolve();
  };

  //#region internals

  private offer(): void {
    if (this.isOver || !this.steer) {
      return;
    }
    if (this.isBusy) {
      this.hasMore = true;
      return;
    }
    this.isBusy = true;
    this.work = this.drain();
  }

  private async drain(): Promise<void> {
    do {
      this.hasMore = false;
      const { steer } = this;
      const isTaking =
        steer !== undefined &&
        (await this.inbox
          .forward({
            deliver: (messageId, items) => this.deliver(steer, messageId, items),
            record: (messageId, items) => this.record(messageId, items),
          })
          .catch(() => false));
      if (!isTaking && this.steer === steer) {
        // The next turn takes this one, and those behind it, in order.
        this.steer = undefined;
      }
    } while (this.hasMore && this.steer && !this.isOver);
    this.isBusy = false;
  }

  /** Whether the agent's turn took the message. */
  private async deliver(steer: AcpTurnSteer, messageId: string, items: Item[]): Promise<boolean> {
    const content = steerContent(items);
    let error: string | undefined;
    if (content && !this.isOver) {
      try {
        const { taken } = await steer({
          content,
          steerId: messageId,
        });
        if (taken) {
          return true;
        }
      } catch (cause) {
        error = errorMessage(cause);
      }
    }
    if (!this.isOver) {
      this.opts.bridge.framework('steer_not_taken', {
        messageId,
        ...(error === undefined
          ? {}
          : {
              error,
            }),
      });
    }
    return false;
  }

  private record(messageId: string, items: Item[]): boolean {
    if (this.isOver) {
      return false;
    }
    const { ctx, bridge } = this.opts;
    for (const item of items) {
      ctx.itemLog.append(item);
      bridge.itemAppended(item);
    }
    bridge.framework('inbox_injected', {
      count: 1,
      messageIds: [
        messageId,
      ],
    });
    return true;
  }

  //#endregion
}

/** A steer's text as the agent takes it; undefined when it holds anything else. */
function steerContent(items: ReadonlyArray<Item>): AcpContentBlock[] | undefined {
  const content: AcpContentBlock[] = [];
  for (const item of items) {
    if (item.type !== 'message' || item.role === 'assistant') {
      return undefined;
    }
    for (const part of item.content) {
      if (part.type !== 'input_text') {
        return undefined;
      }
      content.push({
        type: 'text',
        text: part.text,
      });
    }
  }
  return content.length > 0 ? content : undefined;
}
