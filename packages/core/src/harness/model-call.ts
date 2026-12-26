import type {
  AgentHarnessContract,
  CallModelRequest,
  ItemSchemaRegistry,
  LLMResponse,
  TraceExporter,
} from '@noetic-tools/types';
import { frameworkCast, NoeticConfigError } from '@noetic-tools/types';
import type { OpenRouter } from '@openrouter/agent';
import { drainsOf } from '../runtime/drain';
import {
  cassettePathOf,
  fingerprintToolList,
  olderCassettePathOf,
  safeSchemaFingerprint,
} from '../runtime/durable/cassette-helpers';
import { canonicalizeItems, canonicalizeValue } from '../runtime/durable/cassette-policy';
import { markSpent } from '../util/spent';
import { CallSpanCollector } from './call-span-collector';
import { CallSpend } from './call-spend';
import { activeCassetteOf, CassetteBoundary } from './cassette-boundary';
import { ModelItemEvents } from './model-item-events';
import { ModelLoop } from './model-loop';
import { RoundLedger } from './model-rounds';
import { buildItemSchemaRegistry } from './model-schema';
import type { Spend } from './spend';

/** @internal The error for a model call on a harness with no LLM credentials. */
export function noLlmProviderError(): NoeticConfigError {
  return new NoeticConfigError({
    code: 'NO_LLM_PROVIDER',
    message: 'No LLM provider configured on this harness.',
    hint: 'Pass `callModelDefaults: { apiKey: "..." }` (defaults to the Noetic platform) or set NOETIC_API_KEY. For direct OpenRouter, use `callModelDefaults: { provider: "openrouter", apiKey: "..." }` or set OPENROUTER_API_KEY.',
  });
}

interface AgentHarnessModelCallerOpts {
  agentName: string;
  itemSchemas: ItemSchemaRegistry;
  client?: OpenRouter;
  callModelOverride?: (request: CallModelRequest) => Promise<LLMResponse>;
  streamIdleTimeoutMs: number;
  harness: AgentHarnessContract;
  traceExporter: TraceExporter;
  /** Records each paid round before it is sent. Absent without durable storage. */
  spend?: Spend;
}

/** Tell whoever is watching the context what an overridden model call is given. */
function observeOverriddenCall(request: CallModelRequest): void {
  if (request.signal?.aborted) {
    return;
  }
  request._contextObservation?.request({
    target: 'override',
    model: request.model,
    instructions: request.instructions,
    input: request.items,
    origins: request.items.flatMap((item, index) => {
      const origin = request._contextOrigins?.get(item);
      return origin
        ? [
            {
              ...origin,
              index,
            },
          ]
        : [];
    }),
    round: 0,
    sample: request._decisionSample,
    attempt: request._contextAttempt,
  });
}

/** The whole call on the cassette, or undefined when it records into none. */
function callBoundary(request: CallModelRequest): CassetteBoundary | undefined {
  const cassette = activeCassetteOf(request.ctx);
  if (!cassette) {
    return undefined;
  }
  const stepPath = cassettePathOf(cassette.ctx);
  const older = olderCassettePathOf(cassette.ctx);
  return new CassetteBoundary(cassette, {
    path: stepPath ? `${stepPath}/call` : 'call',
    ...(older !== undefined && {
      olderPath: `${older}/call`,
    }),
    stepId: request.nodeId ?? 'callModel',
    kind: 'callModel',
    request: canonicalizeValue({
      model: request.model,
      instructions: request.instructions,
      input: canonicalizeItems(request.items),
      tools: fingerprintToolList(request.tools),
      toolChoice: request.toolChoice,
      allowedToolNames: request.allowedToolNames,
      serverTools: request._serverTools,
      outputJsonSchema: request.outputJsonSchema ?? safeSchemaFingerprint(request.outputSchema),
      params: request.params,
    }),
  });
}

export class AgentHarnessModelCaller {
  private readonly events: ModelItemEvents;

  constructor(private readonly opts: AgentHarnessModelCallerOpts) {
    this.events = new ModelItemEvents(opts.agentName);
  }

  private newSpanCollector(request: CallModelRequest): CallSpanCollector {
    return new CallSpanCollector(
      this.opts.harness,
      this.opts.traceExporter,
      request.parentSpan ?? request.ctx?.span ?? null,
      request.nodeId,
      request.spanAttributes,
    );
  }

  /** The harness's item schemas, with what the request's layers and tools add. */
  private requestSchemas(request: CallModelRequest): ItemSchemaRegistry {
    return buildItemSchemaRegistry({
      base: this.opts.itemSchemas,
      layers: request.layers,
      tools: request.tools,
    });
  }

  private async callOverriddenModel(
    request: CallModelRequest,
    override: NonNullable<AgentHarnessModelCallerOpts['callModelOverride']>,
  ): Promise<LLMResponse> {
    const itemSchemas = this.requestSchemas(request);
    const cassette = callBoundary(request);
    const replayed = cassette?.replay();
    if (replayed) {
      const recorded = frameworkCast<LLMResponse>(replayed.output);
      const parsedItems = itemSchemas.parseMany(recorded.items);
      this.events.replayed(request.ctx, parsedItems);
      return {
        ...recorded,
        items: parsedItems,
        billedCost: 0,
      };
    }

    const spans = this.newSpanCollector(request);
    const modelSpan = spans.startModelSpan(request.model);
    const finished = drainsOf(request.ctx)?.track(request.ctx, {
      kind: 'model_round',
      model: request.model,
      round: 0,
    });
    let response: LLMResponse | undefined;
    try {
      observeOverriddenCall(request);
      response = await override(request);
      const parsed: LLMResponse = {
        ...response,
        items: itemSchemas.parseMany(response.items),
      };
      spans.finishModelSpan(modelSpan, response.usage, response.cost);
      cassette?.record({
        output: parsed,
        usage: parsed.usage,
        cost: parsed.cost,
      });
      return parsed;
    } finally {
      finished?.(
        response && {
          cost: response.cost ?? 0,
          usage: response.usage,
        },
      );
      await spans.flush();
    }
  }

  private requireModelClient(): OpenRouter {
    if (this.opts.client) {
      return this.opts.client;
    }
    throw noLlmProviderError();
  }

  async callModel(request: CallModelRequest): Promise<LLMResponse> {
    if (this.opts.callModelOverride) {
      return this.callOverriddenModel(request, this.opts.callModelOverride);
    }
    if (!activeCassetteOf(request.ctx)) {
      this.requireModelClient();
    }
    const spans = this.newSpanCollector(request);
    const spend = new CallSpend();
    const roundLedger = RoundLedger.open(request.ctx);
    try {
      return await new ModelLoop({
        request,
        client: () => this.requireModelClient(),
        agentName: this.opts.agentName,
        harness: this.opts.harness,
        baseSchemas: this.opts.itemSchemas,
        itemSchemas: this.requestSchemas(request),
        streamIdleTimeoutMs: this.opts.streamIdleTimeoutMs,
        events: this.events,
        billing: this.opts.spend,
        spans,
        spend,
        roundLedger,
      }).run();
    } catch (error: unknown) {
      throw markSpent(error, spend.charge(), () => roundLedger?.charged());
    } finally {
      await spans.flush();
    }
  }
}
