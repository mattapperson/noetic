/**
 * The model loop behind one `callModel`: ask the model, run the tools it calls,
 * ask again with their results, until it answers without calling any.
 */

import type {
  AgentHarnessContract,
  CallModelRequest,
  ContextInputOrigin,
  Item,
  ItemSchemaRegistry,
  LLMResponse,
  RoundUsage,
  Span,
} from '@noetic-tools/types';
import { frameworkCast, SteerPoint } from '@noetic-tools/types';
import type * as OpenRouterAgent from '@openrouter/agent';
import type { OpenRouter } from '@openrouter/agent';
import { extractOutputItems, historyToInput, itemsToInput } from '../adapters/openrouter';
import { drainsOf } from '../runtime/drain';
import type { SteerInbox } from '../runtime/steer-inbox';
import { dropReplayedSteers, holdSteers, openSteerInbox } from '../runtime/steer-inbox';
import type { CallSpanCollector } from './call-span-collector';
import type { Bill, CallSpend } from './call-spend';
import { itemsOfResumedRound, itemsToKeep } from './finished-items';
import type { ModelItemEvents } from './model-item-events';
import type { Recovery } from './model-recovery';
import { recoverFromEmptyOutput, recoverFromProviderError } from './model-recovery';
import type { PreparedModelRequest } from './model-request';
import { buildTextFormat, prepareModelRequest } from './model-request';
import type { ReplayedRound, RoundLedger } from './model-rounds';
import { openRoundJournal } from './model-rounds';
import { dispatchRound } from './model-stream';
import { disarmSkipped, hasFunctionCalls, replayOutput, runToolRound } from './model-tool-round';
import { RoundCassette } from './round-cassette';
import type { Spend } from './spend';

//#region Types

type ConversationInput = ReturnType<typeof itemsToInput>;
type DispatchedRound = Awaited<ReturnType<typeof dispatchRound>>;
type SdkResponse = NonNullable<DispatchedRound['sdkResponse']>;
type RoundBoundary = ReturnType<RoundCassette['boundary']>;

export interface ModelLoopOpts {
  request: CallModelRequest;
  /**
   * The provider's client. Asked for only when a round has to run live: a call
   * replayed whole needs no credentials.
   *
   * @throws NoeticConfigError `NO_LLM_PROVIDER` when there is none.
   */
  client: () => OpenRouter;
  agentName: string;
  harness: AgentHarnessContract;
  /** The harness's own item schemas. */
  baseSchemas: ItemSchemaRegistry;
  /** Those, with what the request's layers and tools add. */
  itemSchemas: ItemSchemaRegistry;
  streamIdleTimeoutMs: number;
  events: ModelItemEvents;
  billing: Spend | undefined;
  spans: CallSpanCollector;
  spend: CallSpend;
  roundLedger: RoundLedger | undefined;
}

/** A round as the cassette keeps it. */
interface CassetteRound {
  items: Item[];
  usage?: RoundUsage;
  cost?: number;
  serviceTier?: string;
}

/** An answer the provider finished, with what the loop needs to go on from it. */
interface AnsweredRound {
  sdkResponse: SdkResponse;
  modelSpan: Span;
  cassette: RoundBoundary | undefined;
  /** Takes back what the round streamed, when the loop rejects it. */
  discard: (() => void) | undefined;
}

//#endregion

//#region Helpers

const EPHEMERAL_CONTINUE_INPUT = 'continue';

function hasItem(items: ReadonlyArray<Item>, id: string): boolean {
  return items.some((item) => 'id' in item && item.id === id);
}

function withEphemeralContinueInput(input: ConversationInput): OpenRouterAgent.Item[] {
  return [
    ...frameworkCast<OpenRouterAgent.Item[]>(input),
    frameworkCast<OpenRouterAgent.Item>({
      type: 'message',
      role: 'user',
      content: EPHEMERAL_CONTINUE_INPUT,
    }),
  ];
}

/** The conversation as the provider takes it, and which context layer each part came from. */
function buildConversation(
  request: CallModelRequest,
  remaining: PreparedModelRequest['remaining'],
): {
  conversationInput: ConversationInput;
  origins: ContextInputOrigin[];
} {
  const origins: ContextInputOrigin[] = [];
  for (const item of request.items) {
    const origin = request._contextOrigins?.get(item);
    if (origin && item.type === 'message' && item.role === 'system') {
      origins.push({
        ...origin,
        placement: 'instructions',
      });
    }
  }
  const conversationInput = historyToInput(remaining, (item, index) => {
    const origin = request._contextOrigins?.get(item);
    if (origin) {
      origins.push({
        ...origin,
        index,
      });
    }
  });
  return {
    conversationInput,
    origins,
  };
}

//#endregion

//#region Model loop

export class ModelLoop {
  private readonly prepared: PreparedModelRequest;
  private readonly textFormat: ReturnType<typeof buildTextFormat> | undefined;
  private readonly origins: ContextInputOrigin[];
  private readonly conversationInput: ConversationInput;
  private readonly allItems: Item[] = [];
  private readonly journal: ReturnType<typeof openRoundJournal>;
  /** Undefined when the turn's steers are not this call's to take. */
  private steers: SteerInbox | undefined;
  private readonly cassette: RoundCassette | undefined;
  /** In a named context, the ids of replayed items already shown on the item stream. */
  private readonly restaged: Set<string> | undefined;
  /** The first round of this call. The step may have had others, on the view before a recall. */
  private readonly firstRound: number;
  private round: number;
  /** How many answers in a row the loop has rejected. */
  private rejected = 0;
  /** The next request asks the model to go on from the answer just rejected. */
  private recovering = false;
  private servedTier: string | undefined;
  /** A layer asked for recall to run again with a steer that has joined the conversation. */
  private recallDue = false;
  /** The calls that a steer skipped in a round that is not on record yet. */
  private skipped: string[] = [];

  constructor(private readonly opts: ModelLoopOpts) {
    const { request, roundLedger } = opts;
    this.firstRound = request._rounds?.taken ?? 0;
    this.round = this.firstRound;
    this.prepared = prepareModelRequest(request, opts.agentName);
    const { conversationInput, origins } = buildConversation(request, this.prepared.remaining);
    this.conversationInput = conversationInput;
    this.origins = origins;
    this.textFormat = request.outputSchema
      ? buildTextFormat(request.outputSchema, request.outputJsonSchema)
      : undefined;
    this.journal = openRoundJournal({
      roundLedger,
      allItems: this.allItems,
      conversationInput,
      signal: request.signal,
      emit: this.prepared.emitIfAllowed,
    });
    this.steers = openSteerInbox({
      ctx: request.ctx,
      layers: request.layers ?? [],
      harness: opts.harness,
      emit: this.prepared.emitIfAllowed,
      onTaken: (messageId) => this.journal.noteSteer(messageId),
      inConversation: (itemId) =>
        hasItem(this.allItems, itemId) || hasItem(request.ctx?.itemLog.items ?? [], itemId),
    });
    this.restaged = request.ctx?.contextNamespace === undefined ? undefined : new Set<string>();
    this.cassette = RoundCassette.open({
      request,
      prepared: this.prepared,
      textFormat: this.textFormat,
    });
  }

  async run(): Promise<LLMResponse> {
    const hold = holdSteers(this.opts.request.ctx);
    if (!hold?.mayTake) {
      this.steers = undefined;
    }
    try {
      return await this.runRounds();
    } finally {
      if (this.opts.request.ctx?.aborted) {
        this.steers?.returnStaged();
      }
      hold?.release();
    }
  }

  private async runRounds(): Promise<LLMResponse> {
    const { request, roundLedger, itemSchemas, spend } = this.opts;
    // A resume finds the rounds after a recall by their numbers, and must not take them into
    // the conversation from before it. So recall ends the call whether or not it is replayed.
    while (!request.signal?.aborted && !this.recallDue) {
      const replayed = roundLedger?.take(this.round, itemSchemas);
      if (!replayed) {
        if (await this.askRound()) {
          continue;
        }
        break;
      }
      this.replayRound(replayed);
      if (replayed.cut && !hasFunctionCalls(replayed.items)) {
        // The stream was cut after the answer finished: it ends the loop.
        break;
      }
      if (replayed.cut) {
        // Go on from the function calls the stream finished: run them, then ask
        // the model again with their results in the conversation.
        const before = this.allItems.length - replayed.items.length;
        await this.runTools(replayed.items, null, {
          isResumed: true,
        });
        await this.record(spend.keep());
        if (request.signal?.aborted) {
          await this.keepCutRound(this.allItems.length - before);
        }
      }
      this.round += 1;
    }
    return this.response();
  }

  /** The run was cut off in a round that an earlier one had begun, whose items are the last `count`. */
  private async keepCutRound(count: number): Promise<void> {
    const { request, harness, roundLedger } = this.opts;
    const items = this.allItems.splice(this.allItems.length - count);
    this.allItems.push(
      ...(await itemsOfResumedRound(items, {
        ctx: request.ctx,
        harness,
        calls: roundLedger?.calls(this.round),
      })),
    );
  }

  private response(): LLMResponse {
    const { request, roundLedger } = this.opts;
    if (this.recallDue) {
      if (request._rounds) {
        request._rounds.taken = this.round;
      }
      // The step goes on, and may still fail. Its context is charged with these rounds now.
      roundLedger?.chargedAll(this.firstRound, this.round);
    }
    return {
      items: itemsToKeep(this.allItems),
      ...this.opts.spend.totals(),
      ...(this.recallDue
        ? {
            recall: true,
          }
        : {}),
      ...(this.servedTier
        ? {
            serviceTier: this.servedTier,
          }
        : {}),
    };
  }

  /** Put a recorded round back into the conversation. Nothing here waits. */
  private replayRound(replayed: ReplayedRound): void {
    const { ctx } = this.opts.request;
    this.journal.mark(this.round);
    for (const messageId of replayed.steers ?? []) {
      this.journal.noteSteer(messageId);
    }
    if (ctx) {
      dropReplayedSteers(ctx, replayed.steers ?? []);
    }
    this.recallDue = replayed.recall === true;
    this.allItems.push(...replayed.items);
    this.conversationInput.push(...frameworkCast<ConversationInput>(replayed.input));
    for (const item of replayed.appended) {
      ctx?.itemLog.append(item);
    }
    if (this.restaged) {
      this.opts.events.restaged(
        ctx,
        [
          ...replayed.items,
          ...replayed.appended,
        ],
        this.restaged,
      );
    }
    // A cut round never reported usage, so it has no bill to count.
    if (!replayed.charged && !replayed.cut) {
      this.opts.spend.replay(replayed);
    }
    this.prepared.emitIfAllowed('model_round_replayed', {
      round: this.round,
    });
  }

  /** Ask for the next round, from the cassette or the provider. Resolves false when the loop ends. */
  private async askRound(): Promise<boolean> {
    const { request } = this.opts;
    if (!this.journal.marked(this.round)) {
      this.journal.mark(this.round);
    }
    // A graceful stop starts no new round: wait here until it cancels the call.
    await drainsOf(request.ctx)?.hold(request.ctx);
    if (request.signal?.aborted) {
      return false;
    }
    const isRecovery = this.recovering;
    this.recovering = false;
    if (this.steers && (await this.applySteers(this.steers))) {
      // The recall comes before this round is asked, so the steer has a record of its own.
      await this.record(this.opts.spend.keep());
      this.round += 1;
      return true;
    }
    const cassette = this.cassette?.boundary({
      round: this.round,
      toolChoice: this.toolChoice(),
      conversationInput: this.conversationInput,
      isRecovery,
    });
    const recorded = isRecovery ? undefined : cassette?.replay();
    if (recorded) {
      return await this.playCassetteRound(frameworkCast<CassetteRound>(recorded.output));
    }

    const client = this.opts.client();
    const discard = this.prepared.broadcaster?.discardCompletions?.();
    const dispatched = await this.dispatch(client, isRecovery);
    if (request.signal?.aborted) {
      return false;
    }
    const { sdkResponse, modelSpan } = dispatched;
    if (!sdkResponse) {
      return await this.goOnFromSteeredRound(dispatched);
    }
    return await this.takeAnswer({
      sdkResponse,
      modelSpan,
      cassette,
      discard,
    });
  }

  private toolChoice(): PreparedModelRequest['toolChoice']['first'] {
    const { first, rest } = this.prepared.toolChoice;
    return this.round === this.firstRound ? first : rest;
  }

  private dispatch(client: OpenRouter, isRecovery: boolean): Promise<DispatchedRound> {
    const { request, agentName, streamIdleTimeoutMs, billing, spans, spend, itemSchemas } =
      this.opts;
    return dispatchRound({
      request,
      client,
      round: this.round,
      prepared: this.prepared,
      toolChoice: this.toolChoice(),
      modelInput: isRecovery
        ? withEphemeralContinueInput(this.conversationInput)
        : frameworkCast<OpenRouterAgent.Item[]>(this.conversationInput),
      origins: this.origins,
      textFormat: this.textFormat,
      recoveryContinuation: isRecovery,
      agentName,
      idleTimeoutMs: streamIdleTimeoutMs,
      billing,
      drains: drainsOf(request.ctx),
      spans,
      spend,
      steers: this.steers,
      replaySchemas: itemSchemas,
      journal: this.journal,
    });
  }

  private async playCassetteRound(recorded: CassetteRound): Promise<boolean> {
    const { events, itemSchemas, request, spend } = this.opts;
    const roundItems = itemSchemas.parseMany(recorded.items);
    events.replayed(request.ctx, roundItems);
    if (recorded.usage || recorded.cost) {
      spend.replay({
        usage: recorded.usage ?? {
          inputTokens: 0,
          outputTokens: 0,
        },
        cost: recorded.cost ?? 0,
      });
    }
    this.servedTier = recorded.serviceTier ?? this.servedTier;
    this.prepared.emitIfAllowed('model_round_replayed', {
      round: this.round,
    });
    this.takeRound(roundItems);
    const ranTools = await this.runTools(roundItems, null);
    if (this.isFinal(ranTools)) {
      return false;
    }
    if (!ranTools) {
      replayOutput(this.conversationInput, roundItems);
    }
    this.round += 1;
    return true;
  }

  /**
   * A steer stopped the stream before its last item. The provider reports no usage for a
   * response that it did not finish; one that it did finish is billed whole.
   */
  private async goOnFromSteeredRound({ finishedItems, modelSpan }: DispatchedRound): Promise<true> {
    const bill = this.opts.spend.keep();
    const roundItems = this.opts.itemSchemas.parseMany(frameworkCast<Item[]>(finishedItems));
    this.prepared.emitIfAllowed('model_call_steered', {
      round: this.round,
      itemCount: roundItems.length,
    });
    this.takeRound(roundItems);
    // Let the round's cut records land first: each one prunes what is beneath the
    // round's key, which is where the calls about to run are recorded.
    await this.journal.wait();
    const ranTools = await this.runTools(roundItems, modelSpan, {
      isReplayedWhole: true,
    });
    if (!ranTools) {
      replayOutput(this.conversationInput, roundItems);
    }
    await this.record(bill);
    this.round += 1;
    return true;
  }

  /** Go on from a finished answer, or reject it. Resolves false when the answer ends the loop. */
  private async takeAnswer(answer: AnsweredRound): Promise<boolean> {
    const { sdkResponse, modelSpan, cassette, discard } = answer;
    const recovery = await this.journal.check(() =>
      recoverFromProviderError(sdkResponse, this.attempt()),
    );
    if (this.isRejected(recovery, discard)) {
      return true;
    }
    const roundItems = this.opts.itemSchemas.parseMany(extractOutputItems(sdkResponse));
    const outputRecovery = await this.journal.check(() =>
      recoverFromEmptyOutput(sdkResponse, roundItems, this.attempt()),
    );
    if (this.isRejected(outputRecovery, discard)) {
      return true;
    }
    this.rejected = 0;
    const bill = this.opts.spend.keep();
    this.prepared.emitIfAllowed('model_call_completed', {
      round: this.round,
      itemCount: sdkResponse.output?.length ?? 0,
    });
    this.servedTier = sdkResponse.serviceTier ?? undefined;
    cassette?.record({
      output: {
        items: roundItems,
        usage: bill.usage,
        cost: bill.cost,
        ...(this.servedTier !== undefined && {
          serviceTier: this.servedTier,
        }),
      },
      usage: bill.usage,
      cost: bill.cost,
    });
    this.takeRound(roundItems);

    // No cut record may land after a call of this round is recorded.
    await this.journal.wait();
    const ranTools = await this.runTools(roundItems, modelSpan);
    if (this.isFinal(ranTools)) {
      // The step's own record covers the round that ends the loop. A cut record
      // left behind would hand a retry this answer after the step rejected it.
      await this.journal.drop();
      return false;
    }
    if (!ranTools) {
      replayOutput(this.conversationInput, roundItems);
    }
    await this.record(bill);
    this.round += 1;
    return true;
  }

  /**
   * Take what the model said in a round. Reasoning that it ends in led to nothing. It goes here,
   * where the rounds are still apart: later it would pass for the next round's.
   */
  private takeRound(roundItems: ReadonlyArray<Item>): void {
    this.allItems.push(...itemsToKeep(roundItems));
  }

  private attempt(): Parameters<typeof recoverFromProviderError>[1] {
    return {
      round: this.round,
      rejected: this.rejected,
      emitIfAllowed: this.prepared.emitIfAllowed,
    };
  }

  /** Note a rejected answer, so the same round is asked again. */
  private isRejected(recovery: Recovery, discard: AnsweredRound['discard']): boolean {
    if (recovery.kind === 'ok') {
      return false;
    }
    discard?.();
    this.rejected = recovery.rejected;
    this.recovering = true;
    return true;
  }

  /**
   * Whether the round just taken ends the loop. A steer staged while the final
   * answer streamed gets its own round, so the model answers it inside this call
   * rather than in the next turn.
   */
  private isFinal(ranTools: boolean): boolean {
    return !ranTools && !this.steers?.hasStaged();
  }

  /** Run the tools the round asks for. Resolves whether it asked for any. */
  private async runTools(
    roundItems: Item[],
    modelSpan: Span | null,
    {
      isResumed = false,
      isReplayedWhole = false,
    }: {
      isResumed?: boolean;
      /** The next request has all that the model said in the round, and not just its calls. */
      isReplayedWhole?: boolean;
    } = {},
  ): Promise<boolean> {
    const { harness, baseSchemas, events, request, spans, roundLedger } = this.opts;
    const ranTools = await runToolRound(
      {
        harness,
        itemSchemas: baseSchemas,
        emitItemAppended: (ctx, item) => events.appended(ctx, item),
      },
      {
        roundItems,
        request,
        prepared: this.prepared,
        allItems: this.allItems,
        conversationInput: this.conversationInput,
        round: this.round,
        spans,
        modelSpan,
        steers: this.steers,
        calls: roundLedger?.calls(this.round),
        isResumed,
        isReplayedWhole,
        onSkipped: (callId) => this.skipped.push(callId),
      },
    );
    // The round's record says which calls were skipped, so it holds the steer they
    // were skipped for: the steer's own place in storage may not outlive the host.
    if (ranTools && this.steers && !request.signal?.aborted) {
      this.joinSteers(this.steers, this.round + 1);
    }
    return ranTools;
  }

  private async record(bill: Bill): Promise<void> {
    const isStored = await this.journal.record({
      ...bill,
      ...(this.recallDue && {
        recall: true,
      }),
    });
    const { harness, request, roundLedger } = this.opts;
    if ((isStored || !roundLedger) && request.ctx) {
      await disarmSkipped(harness, request.ctx, this.skipped.splice(0));
    }
  }

  /**
   * Offer queued steers before a model call and add the applied ones to the
   * conversation. Returns whether a layer asked for recall to run again before
   * the call goes on.
   */
  private async applySteers(steers: SteerInbox): Promise<boolean> {
    await steers.offer(SteerPoint.BeforeRound);
    this.joinSteers(steers, this.round);
    return this.recallDue;
  }

  /**
   * Add the applied steers to the conversation that `round` asks the model with. They
   * join `allItems` rather than the log so the log keeps them in the order the model
   * saw them.
   */
  private joinSteers(steers: SteerInbox, round: number): void {
    const { messageIds, items, recall } = steers.takeStaged([
      ...(this.opts.request.ctx?.itemLog.items ?? []),
      ...this.allItems,
    ]);
    if (messageIds.length === 0) {
      return;
    }
    this.recallDue ||= recall;
    this.conversationInput.push(...itemsToInput(items));
    for (const item of items) {
      this.allItems.push(item);
      this.opts.events.appended(this.opts.request.ctx, item);
    }
    this.prepared.emitIfAllowed('inbox_injected', {
      round,
      count: messageIds.length,
      messageIds,
    });
  }
}

//#endregion
