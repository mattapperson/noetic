/** A model call a context layer makes from one of its hooks, recorded and replayed in cassette mode (spec 39). */

import type { CallModelRequest, Context, LLMResponse } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { activeCassetteOf, CassetteBoundary } from './cassette-boundary';
import {
  ContextImpl,
  canonicalizeItems,
  canonicalizeValue,
  cassettePathOf,
  createCassetteToolCollector,
  enterSuppressedCassetteLane,
  fingerprintToolList,
  safeSchemaFingerprint,
} from './deps/runtime';

//#region Types

export interface LayerModelHost {
  /** The harness's own model, for a request that names none. */
  model: string | undefined;
  callModel(request: CallModelRequest): Promise<LLMResponse>;
  /** `callModel` past the strict cassette's block on live calls. */
  callModelLive(request: CallModelRequest): Promise<LLMResponse>;
}

//#endregion

//#region Public API

export async function callModelForLayer(
  host: LayerModelHost,
  ctx: Context,
  request: CallModelRequest,
): Promise<LLMResponse> {
  const cassette = activeCassetteOf(ctx);
  if (!cassette) {
    return host.callModel(request);
  }
  const basePath = cassettePathOf(ctx);
  const ordinal =
    ctx instanceof ContextImpl ? ctx.nextBoundaryOrdinal(`${basePath}/layer-call`) : 0;
  const rawItems = 'items' in request && Array.isArray(request.items) ? request.items : [];
  const boundary = new CassetteBoundary(cassette, {
    path: basePath ? `${basePath}/layer-call#${ordinal}` : `layer-call#${ordinal}`,
    stepId: 'layer-call',
    kind: 'layer-call',
    request: canonicalizeValue({
      model: request.model ?? host.model,
      instructions: request.instructions,
      input: canonicalizeItems(rawItems),
      params: request.params,
      tools: fingerprintToolList(request.tools),
      toolChoice: request.toolChoice,
      outputJsonSchema: request.outputJsonSchema ?? safeSchemaFingerprint(request.outputSchema),
    }),
  });
  const recorded = boundary.replay();
  if (recorded) {
    return {
      ...frameworkCast<LLMResponse>(recorded.output),
      billedCost: 0,
    };
  }
  const suppressedCtx = enterSuppressedCassetteLane(ctx, createCassetteToolCollector(ctx));
  const response = await host.callModelLive(
    frameworkCast<CallModelRequest>({
      ...request,
      ctx: suppressedCtx,
    }),
  );
  boundary.record({
    output: response,
    usage: response.usage,
    cost: response.cost,
  });
  return response;
}

//#endregion
