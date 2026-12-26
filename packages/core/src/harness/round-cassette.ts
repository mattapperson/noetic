/** The rounds of one model loop on the cassette (spec 39). */

import type { CallModelRequest } from '@noetic-tools/types';
import {
  cassettePathOf,
  fingerprintToolList,
  olderCassettePathOf,
} from '../runtime/durable/cassette-helpers';
import { canonicalizeItems, canonicalizeValue } from '../runtime/durable/cassette-policy';
import type { ActiveCassette } from './cassette-boundary';
import { activeCassetteOf, CassetteBoundary } from './cassette-boundary';
import type { PreparedModelRequest } from './model-request';

//#region Types

interface RoundCassetteOpts {
  request: CallModelRequest;
  prepared: PreparedModelRequest;
  textFormat: unknown;
}

interface RoundAttempt {
  round: number;
  toolChoice: PreparedModelRequest['toolChoice']['first'];
  conversationInput: ReadonlyArray<unknown>;
  /** The round is asked again after an answer the loop rejected. */
  isRecovery: boolean;
}

//#endregion

//#region Public API

export class RoundCassette {
  private readonly stepPath: string;
  /** What the round was first asked with, which a recovered round is recorded under. */
  private firstAttemptInput: ReadonlyArray<unknown> | undefined;

  private constructor(
    private readonly cassette: ActiveCassette,
    private readonly opts: RoundCassetteOpts,
  ) {
    this.stepPath = cassettePathOf(cassette.ctx);
  }

  /** Undefined when the call records into no cassette. */
  static open(opts: RoundCassetteOpts): RoundCassette | undefined {
    const cassette = activeCassetteOf(opts.request.ctx);
    return cassette && new RoundCassette(cassette, opts);
  }

  boundary({ round, toolChoice, conversationInput, isRecovery }: RoundAttempt): CassetteBoundary {
    if (!isRecovery) {
      this.firstAttemptInput = [
        ...conversationInput,
      ];
    }
    const { request, prepared, textFormat } = this.opts;
    const older = olderCassettePathOf(this.cassette.ctx);
    return new CassetteBoundary(this.cassette, {
      path: this.stepPath ? `${this.stepPath}/round#${round}` : `round#${round}`,
      ...(older !== undefined && {
        olderPath: `${older}/round#${round}`,
      }),
      stepId: request.nodeId ?? 'callModel',
      kind: 'model_round',
      request: canonicalizeValue({
        model: request.model,
        instructions: prepared.instructions,
        input: canonicalizeItems(this.firstAttemptInput ?? conversationInput),
        tools: fingerprintToolList(request.tools),
        toolChoice,
        allowedToolNames: request.allowedToolNames,
        serverTools: request._serverTools,
        textFormat,
        params: request.params,
      }),
    });
  }
}

//#endregion
