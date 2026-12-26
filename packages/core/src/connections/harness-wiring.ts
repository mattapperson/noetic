/**
 * How an `AgentHarness` holds its connections (spec 35 § Configuring
 * connections, § Triggers; spec 08 § Connections and Triggers): the registry,
 * the trigger runner, the connection view layers, and the gate hooks that
 * route gate 5 through the harness's `beforeToolCall` layers and approver.
 *
 * Construction is synchronous and validates the configuration; providers
 * connect and triggers start listening in `start()`.
 */

import type {
  ApproveRequest,
  ArtifactStore,
  ConnectionEntries,
  ConnectionTrigger,
  Context,
  ContextLayer,
  ExecuteInput,
  ExecuteOptions,
  Item,
  SecretResolver,
  SteeringDecision,
  StorageAdapter,
  SubprocessChoice,
  Tool,
  ToolApprover,
} from '@noetic-tools/types';
import {
  CONNECTION_EVENT_ITEM_TYPE,
  createMessage,
  frameworkCast,
  SteeringAction,
} from '@noetic-tools/types';
import { emitFrameworkEvent, getBroadcaster } from '../runtime/broadcaster-utils';
import { ContextImpl } from '../runtime/context-impl';
import type { EventBroadcaster } from '../runtime/event-broadcaster';
import {
  heldArgsHash,
  heldCallsOf,
  heldScopeOf,
  holdIdAt,
  mayWriteHolds,
  noteSent,
  questionIdOf,
  refuseRepeat,
} from '../runtime/held-calls';
import {
  askApproval,
  awaitApproval,
  earlierStepApproval,
  waitForAnswer,
} from '../runtime/tool-approval';
import type { EarlierApproval, PlaceOfAsk } from '../runtime/tool-call-result';
import type { GateHooks, GateRequest } from './gates';
import { buildConnectionTools } from './model-tools';
import type { ConnectionFrameworkEventRecord, ConnectionRuntime } from './registry';
import { createConnectionRuntime } from './registry';
import { runEvery } from './settle';
import type { TriggerDelivery, TriggerRunnerOptions } from './triggers';
import { TriggerRunner, validateTriggers } from './triggers';
import { connectionViewLayers } from './views';

//#region Types

/** The harness surface the wiring calls back into. */
export interface WiredHarness {
  readonly config: {
    readonly name: string;
    readonly approveToolCall?: ToolApprover;
  };
  beforeToolCall(
    layers: ContextLayer[],
    toolName: string,
    toolArgs: unknown,
    ctx: Context,
    callId?: string,
  ): Promise<SteeringDecision>;
  approve(request: ApproveRequest): Promise<SteeringDecision>;
  execute(input: ExecuteInput, options?: ExecuteOptions): Promise<void>;
}

/** `createHarnessConnections` options. */
export interface HarnessConnectionsOptions {
  readonly harness: WiredHarness;
  /**
   * Resolves once a message that `execute()` took is answered, or on record for whichever host
   * goes on with its thread. Rejects when neither is to come.
   */
  readonly accepted: (threadId: string, messageId: string) => Promise<void>;
  readonly connections?: ConnectionEntries;
  readonly triggerTurnOn?: ReadonlyArray<ConnectionTrigger>;
  /** A scheduled trigger moved on (`TriggerRunnerOptions.onSchedule`). */
  readonly onSchedule?: () => Promise<void>;
  /** How connections with no event for a trigger are watched (`TriggerRunnerOptions.observation`). */
  readonly observation?: TriggerRunnerOptions['observation'];
  readonly storage: StorageAdapter;
  readonly artifacts: ArtifactStore;
  readonly secrets?: SecretResolver;
  readonly subprocess?: SubprocessChoice;
  /** Every session broadcaster, for events that concern no one context. */
  readonly broadcasters: () => Iterable<EventBroadcaster>;
}

/** A harness's connections. */
export interface HarnessConnections {
  readonly registry: ConnectionRuntime;
  /** One view layer per non-pool connection. */
  readonly views: ReadonlyArray<ContextLayer>;
  /** Connects providers and starts triggers. Idempotent. */
  start(): Promise<void>;
  /** Stops triggers and releases every connection. */
  close(): Promise<void>;
  /** A turn's connection tools: the harness's, and the ones attached under `rootId`. */
  tools(rootId?: string): Tool[];
  /** The harness's triggers: its own, and those added while it runs. */
  readonly triggers: TriggerRunner;
}

//#endregion

//#region Helpers

function deny(guidance: string): SteeringDecision {
  return {
    action: SteeringAction.Deny,
    guidance,
  };
}

/** What the call of each step is asked about under, by the step's context: gates come to it again. */
const stepQuestions = new WeakMap<Context, Promise<string>>();

/** What a step's call is asked about under: where an earlier run asked, though the step has moved. */
function stepQuestionOf(
  ctx: Context,
  { op, callId = op, toolName, args }: Pick<GateRequest, 'op' | 'callId' | 'toolName' | 'args'>,
): Promise<string> {
  const question =
    stepQuestions.get(ctx) ??
    questionIdOf(ctx, {
      callId: holdIdOf(ctx, callId),
      argsHash: heldArgsHash(toolName, args),
    });
  stepQuestions.set(ctx, question);
  return question;
}

/** What an earlier run of this call was told when the gate asked for a person's approval. */
async function earlierAtGate(
  harness: WiredHarness,
  request: GateRequest,
  needsApproval: boolean,
): Promise<EarlierApproval | undefined> {
  const { ctx, caller, callId, hold, place, toolName, args } = request;
  const holds = heldCallsOf(harness);
  if (place) {
    const asked = await holds.load(heldScopeOf(place.ctx), questionAt(place, toolName));
    return (
      asked && {
        kind: 'ask',
        matched: true,
      }
    );
  }
  // A model's record is under the tool it called: its pipeline matched it already.
  if (caller === 'model') {
    return needsApproval ? undefined : hold?.earlier;
  }
  if (!ctx || callId === undefined) {
    return undefined;
  }
  const holdId = await stepQuestionOf(ctx, request);
  return earlierStepApproval(
    await holds.prior(heldScopeOf(ctx), holdId, () => mayWriteHolds(ctx)),
    {
      ctx,
      holdId,
      toolName,
      argsHash: heldArgsHash(toolName, args),
      needsApproval,
    },
  );
}

/** What the question about the call at `place` is held under. */
function questionAt({ path }: PlaceOfAsk, toolName: string): string {
  return holdIdAt(path, toolName);
}

function gateHooks(harness: WiredHarness): GateHooks {
  return {
    async beforeCall(request: GateRequest): Promise<SteeringDecision> {
      const layers = request.ctx?.layers;
      if (!request.ctx || !layers || layers.length === 0) {
        return {
          action: SteeringAction.Allow,
        };
      }
      const decide = (ctx: Context): Promise<SteeringDecision> =>
        harness.beforeToolCall(layers, request.toolName, request.args, ctx, request.callId);
      return request.place ? request.place.ask(decide) : decide(request.ctx);
    },
    // A long operation asked a question (MCP Tasks `input_required`). It is held for
    // a person as a question: the answer goes back to the operation; declined, the
    // operation is left without one.
    async answerInput(request) {
      const question = request.status.request;
      if (!request.ctx || !question) {
        return undefined;
      }
      const args = {
        taskId: request.status.taskId,
        question: question.message,
      };
      // Kept until the step is on record: the operation may not have got it yet when the turn
      // is cut off, and asks again then.
      const answer = await waitForAnswer(
        {
          harness,
          ctx: request.ctx,
        },
        {
          callId: `${holdIdOf(request.ctx, request.callId ?? request.op)}:input:${question.id}`,
          name: request.toolName,
          args,
          argsHash: heldArgsHash(request.toolName, args),
          reason: 'question',
          request: question,
          question: {
            message: question.message,
            ...(question.schema
              ? {
                  schema: question.schema,
                }
              : {}),
          },
        },
      );
      return answer.resolution?.hasOutput
        ? {
            answer: answer.resolution.output,
          }
        : undefined;
    },
    earlier: (request, needsApproval) => earlierAtGate(harness, request, needsApproval),
    repeated: async ({ place, toolName: name, args, connection, op }) =>
      place &&
      refuseRepeat(harness, {
        ...place,
        name,
        args,
        connection,
        op,
      }),
    sending: async ({ place, toolName: name, args }, key) =>
      place &&
      noteSent(harness, {
        ...place,
        name,
        args,
        key,
      }),
    async approve(request: GateRequest): Promise<SteeringDecision> {
      const { ctx, toolName, args: toolArgs, callId } = request;
      if (!ctx) {
        return deny(`'${request.op}' needs approval, but the call has no context to ask from`);
      }
      // A step's call, written in TypeScript or in a document, has no round to come
      // back to, so it waits where it is until a person answers, and the turn may
      // park meanwhile.
      if (request.caller !== 'model') {
        const approval = await awaitApproval({
          harness,
          toolName,
          toolArgs,
          callId: holdIdOf(ctx, callId ?? request.op),
          recordId: await stepQuestionOf(ctx, request),
          ctx,
        });
        return approval.decision;
      }
      const { place } = request;
      if (place) {
        // No model called the tool but a step or code, which asks for itself and waits, as
        // `harness.approve()` does.
        const { decision } = await place.ask((at) =>
          awaitApproval({
            harness,
            toolName,
            toolArgs,
            callId: toolName,
            recordId: questionAt(place, toolName),
            ctx: at,
            keepAnswer: true,
          }),
        );
        return decision;
      }
      if (!request.hold) {
        return harness.approve({
          toolName,
          toolArgs,
          callId: toolName,
          ctx,
        });
      }
      // A model's tool call can be held for a person: its tool pipeline writes the
      // record when this throws, and answers from it when the call is made again.
      const approval = await askApproval({
        harness,
        toolName,
        toolArgs,
        callId,
        recordId: request.hold.recordId,
        ctx,
        matched: request.hold.matched,
      });
      return approval.decision;
    },
  };
}

/**
 * The id a step's held call is kept under: its dispatch path, since a step id
 * repeats across loop iterations and a path does not.
 */
function holdIdOf(ctx: Context, fallback: string): string {
  return (ctx instanceof ContextImpl ? ctx.currentDispatch()?.path : undefined) ?? fallback;
}

function broadcast(
  options: HarnessConnectionsOptions,
  event: ConnectionFrameworkEventRecord,
): void {
  const data = frameworkCast<Record<string, unknown>>(event.data);
  const own = event.ctx ? getBroadcaster(event.ctx) : undefined;
  const targets = own
    ? [
        own,
      ]
    : [
        ...options.broadcasters(),
      ];
  for (const broadcaster of targets) {
    emitFrameworkEvent({
      broadcaster,
      agentName: options.harness.config.name,
      eventType: event.type,
      data,
    });
  }
}

async function deliverTurn(
  { harness, accepted }: HarnessConnectionsOptions,
  delivery: TriggerDelivery,
): Promise<void> {
  const eventItem = frameworkCast<Item>({
    type: CONNECTION_EVENT_ITEM_TYPE,
    id: `connection-event-${delivery.messageId}`,
    trigger: delivery.trigger,
    event: delivery.event,
  });
  await harness.execute(
    [
      createMessage(delivery.input, 'user'),
      eventItem,
    ],
    {
      threadId: delivery.threadId,
      messageId: delivery.messageId,
    },
  );
  await accepted(delivery.threadId, delivery.messageId);
}

//#endregion

//#region Public API

/**
 * Builds a harness's connections from its options.
 *
 * @throws NoeticConfigError `CONNECTION_INVALID` for a malformed entry or trigger,
 * `CONNECTION_UNKNOWN` for a trigger naming an unknown connection.
 */
export function createHarnessConnections(options: HarnessConnectionsOptions): HarnessConnections {
  // Set once the runner exists: the registry reports changes from the moment it connects.
  let changed: (() => void) | undefined;
  const registry = createConnectionRuntime({
    connections: options.connections,
    storage: options.storage,
    artifacts: options.artifacts,
    secrets: options.secrets,
    subprocess: options.subprocess,
    hooks: gateHooks(options.harness),
    onFrameworkEvent: (event) => {
      broadcast(options, event);
      // A connection became ready, went away or changed its manifest: pattern
      // triggers are matched again. A lease moving says nothing of the kind.
      if (event.type === 'connection_changed' && !('lease' in event.data && event.data.lease)) {
        changed?.();
      }
    },
  });
  const triggers = options.triggerTurnOn ?? [];
  validateTriggers(triggers, registry.names());
  // Always built: a trigger can be added while the harness runs, and ones added on
  // an earlier run are read back from storage at start.
  const runner = new TriggerRunner({
    runtime: registry,
    triggers,
    storage: options.storage,
    onSchedule: options.onSchedule,
    observation: options.observation,
    deliver: (delivery) => deliverTurn(options, delivery),
  });
  changed = () => runner.connectionChanged();
  const views = connectionViewLayers(registry);
  let starting: Promise<void> | undefined;
  return {
    registry,
    views,
    start(): Promise<void> {
      starting ??= (async (): Promise<void> => {
        await registry.start();
        await runner.start();
      })().catch((error: unknown) => {
        // Every turn waits for the start. One that failed, as storage did for a
        // moment, is tried again by the next turn, not kept to fail them all.
        starting = undefined;
        throw error;
      });
      return starting;
    },
    async close(): Promise<void> {
      await runEvery([
        () => runner.close(),
        () => registry.close(),
      ]);
    },
    tools: (rootId) => buildConnectionTools(registry, rootId),
    triggers: runner,
  };
}

//#endregion
