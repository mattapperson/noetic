/**
 * The client host as a step's turns use it: what the agent sends reaches the turn's
 * event bridge and the step's tools, and a tool pipeline failure ends the turn.
 */

import type {
  AcpAgent,
  AcpClientActivity,
  AcpClientHost,
  Context,
  ContextData,
  ContextLayer,
  StepAcpAgent,
} from '@noetic-tools/types';
import { TURN_CUT_ABORT } from '../runtime/durable/parking';
import { AcpEventBridge } from './acp-events';
import type { HostBindingOptions } from './acp-host';
import { bindHostToStep, buildHost } from './acp-host';
import type { QuestionAsker } from './acp-questions';
import type { AcpToolRunner } from './acp-tools';
import type { TurnError } from './acp-turn';
import { cutReasonOf, refusedEntryIn } from './turn-ending';

interface AcpTurnHostOptions<TContext, I, O> {
  step: StepAcpAgent<TContext, I, O>;
  ctx: Context<ContextData>;
  agent: AcpAgent;
  questions: QuestionAsker;
  layers: ContextLayer[] | undefined;
  tools: AcpToolRunner | undefined;
}

export class AcpTurnHost<TContext, I, O> {
  /**
   * A tool pipeline error fails the step, as it does in `callModel`: it is
   * kept, the agent's turn is cancelled, and the error is thrown once the
   * turn has unwound.
   */
  readonly turnError: TurnError = {};

  /**
   * `session/load` replays the session's conversation as updates. They are the
   * agent's history, not this turn's work: they reach raw-event consumers
   * marked `replay: true`, and never the text, reasoning or item streams.
   */
  reloading = false;

  /** The step's own session. Any other that asks is a subagent's. */
  sessionId: string | undefined;

  constructor(private readonly opts: AcpTurnHostOptions<TContext, I, O>) {}

  /** A bridge for one turn's events. */
  openBridge(): AcpEventBridge {
    const { step, ctx, agent } = this.opts;
    const bridge = new AcpEventBridge(step, ctx);
    bridge.identifyToolCalls(agent.toolIdOf?.bind(agent));
    return bridge;
  }

  build(
    events: AcpEventBridge,
    opts: {
      cwd: string;
      subprocess: string;
      signal: AbortSignal;
    },
  ): AcpClientHost {
    return buildHost({
      ...this.bindingFor(events),
      ...opts,
    });
  }

  /** Point `host` at the turn whose events `events` takes. */
  bind(host: AcpClientHost, events: AcpEventBridge): void {
    bindHostToStep(host, this.bindingFor(events));
  }

  private bindingFor(events: AcpEventBridge): HostBindingOptions<TContext, I, O> {
    const { step, ctx, agent, questions, layers, tools } = this.opts;
    return {
      step,
      ctx,
      questions,
      agentId: agent.agentId,
      layers,
      onUpdate: (notification) => {
        // A loaded session's history is not this turn's output.
        if (this.reloading) {
          return;
        }
        tools?.observe(notification.update);
        events.forward(notification);
      },
      onChildUpdate: (update) => {
        // A loaded session's history is not this turn's work, its subagents' included.
        if (this.reloading) {
          return;
        }
        // Its lineage first: a hold the announcement renames names the nested
        // agent only once the turn knows where it sits.
        events.forwardChild(update);
        tools?.observeChild(update.sessionId, update.update);
      },
      onActivity: (activity: AcpClientActivity) => {
        events.forwardActivity(activity);
      },
      tools,
      events,
      ownSession: () => this.sessionId,
      failTurn: (error: unknown) => this.fail(error),
    };
  }

  private fail(error: unknown): void {
    if (this.turnError.error !== undefined) {
      return;
    }
    this.turnError.error = error;
    // The turn is cut, to be resumed: its agent is the next host's, not to be stopped.
    // An entry storage refuses only holds its path in an open graph.
    if (cutReasonOf(error) && !refusedEntryIn(error)) {
      this.opts.ctx.abort(TURN_CUT_ABORT);
      return;
    }
    void this.turnError.cancel?.().catch(() => undefined);
  }
}
