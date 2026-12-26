import type { StandardSchemaV1 } from '@standard-schema/spec';
import type { ZodError } from 'zod';
import type { BlobRef, ConnectionErrorPayload, ConnectionInputRequest } from './connection';

/**
 * @public Why a change to an open graph's paths was refused.
 *
 * - `not_open`: the thread has no graph of this id that takes additions now. One whose turn
 *   has only just begun may still open.
 * - `closed`: the graph was closed.
 * - `key_reused`: the key is that of an addition with other content.
 * - `id_used`: the graph has, or had, a path with one of the ids.
 * - `in_use`: a path to drop has not ended, or a path that remains depends on it.
 * - `invalid`: the item, or a node in it, cannot be taken.
 */
export type PathsRefusal = 'not_open' | 'closed' | 'key_reused' | 'id_used' | 'in_use' | 'invalid';

/** @public Discriminated union of all structured error kinds raised by the runtime. */
export type NoeticError =
  | {
      kind: 'step_failed';
      stepId: string;
      cause: Error;
      retriesExhausted: boolean;
    }
  | {
      kind: 'model_refused';
      stepId: string;
      refusal: string;
    }
  | {
      kind: 'model_parse_error';
      stepId: string;
      raw: string;
      schema: StandardSchemaV1;
      /** Real `ZodError` for Zod schemas; synthetic `custom` issues adapted from the vendor's Standard Schema issues otherwise. */
      zodError: ZodError;
    }
  | {
      kind: 'model_rate_limit';
      stepId: string;
      retryAfter?: number;
    }
  | {
      kind: 'fork_partial';
      stepId: string;
      succeeded: Array<{
        stepId: string;
        value: unknown;
      }>;
      failed: Array<{
        stepId: string;
        error: NoeticError;
      }>;
    }
  | {
      /**
       * A spawn's child succeeded but a context layer's `onReturn` hook (for
       * example a summarizer) failed. The runtime does not throw this: the
       * spawn returns `childOutput` and reports this error as a layer
       * diagnostic and a span event, so the child's work is never discarded.
       */
      kind: 'spawn_summary_failed';
      stepId: string;
      childOutput: unknown;
      summaryCause: Error;
    }
  | {
      kind: 'channel_timeout';
      channelName: string;
      timeout: number;
    }
  | {
      kind: 'channel_closed';
      channelName: string;
    }
  | {
      kind: 'cancelled';
      reason?: string;
    }
  | {
      /**
       * Raised by `ItemSchemaRegistry` when an item fails extension-schema
       * validation: either a category item (e.g. a tool result) matches none
       * of the schemas registered for its category, or — under
       * `strictUnknownExtensions` — an unknown item type matches no
       * registered extension schema. `itemType` is set for the
       * unknown-item-type case.
       */
      kind: 'item_schema_mismatch';
      category: 'items' | 'developerMessages' | 'toolCalls' | 'toolResults';
      itemType?: string;
    }
  | {
      kind: 'budget_exceeded';
      field: 'cost' | 'steps' | 'duration';
      limit: number;
      actual: number;
    }
  | {
      kind: 'steering_denied';
      guidance?: string;
    }
  | {
      /** Disconnected, its pool stayed full past `waitMs`, or an event stream it was waiting on ended (spec 35). */
      kind: 'connection_unavailable';
      connection: string;
      reason: string;
    }
  | {
      /** The server refused or failed the operation; `error.code` is from spec 36 § Errors. */
      kind: 'connection_failed';
      connection: string;
      op: string;
      error: ConnectionErrorPayload;
    }
  | {
      /** A ref was not issued here, belongs to another connection than the call's target, or is stale. */
      kind: 'connection_ref_invalid';
      connection: string;
      reason: string;
    }
  | {
      /** A secret was used outside a `sensitive` field or by the model. */
      kind: 'connection_secret_refused';
      connection: string;
      op: string;
    }
  | {
      /** A long-running operation asked a question nobody could answer. */
      kind: 'connection_input_required';
      connection: string;
      request: ConnectionInputRequest;
    }
  | {
      /** A resumed run's connection was replaced and cannot safely be driven again (spec 35 § Durability). */
      kind: 'connection_resume_refused';
      connection: string;
      reason: string;
    }
  | {
      /** A write may have reached the provider, but there is no safe way to recover its outcome. */
      kind: 'connection_outcome_unknown';
      connection: string;
      op: string;
      key: string;
      /** The operation promises to return the same outcome for this key. */
      retry?: 'same-key' | 'task';
      /**
       * Code that ran again came to the operation with other arguments, and not to the call that it had
       * sent under `key`: the two can be the same one. The later one was not sent.
       */
      changed?: {
        sent: unknown;
        now: unknown;
      };
      /** How a person can settle it, when the question is on record though nobody was there to ask. */
      howToSettle?: string;
    }
  | {
      /** A subprocess launch may have run, with no recorded result. */
      kind: 'subprocess_outcome_unknown';
      stepId: string;
      cause?: Error;
    }
  | {
      /** A sent prompt has no recoverable result. The agent may have acted. */
      kind: 'acp_outcome_unknown';
      stepId: string;
      sessionId?: string;
      cause?: Error;
    }
  | {
      /** The host lost its ACP link; the original prompt can be collected on a later attachment. */
      kind: 'acp_link_lost';
      stepId: string;
      cause: Error;
    }
  | {
      /** Another harness took this turn; this one stopped writing (spec 23 § One writer per turn). */
      kind: 'lease_lost';
      executionId: string;
      /** The term this harness held. */
      term: number;
      reason: string;
    }
  | {
      /** A durable record could not be written, so the turn stopped rather than run on unrecorded (spec 23 § Fail-stop). */
      kind: 'ledger_write_failed';
      executionId: string;
      /** The ledger path or record that failed to land. */
      path: string;
      cause: Error;
    }
  | {
      /**
       * A turn resumed under a newer flow version would have to redo a step that
       * already had a lasting effect, so it stopped instead (spec 23 § Versions).
       */
      kind: 'turn_stuck';
      executionId: string;
      /** The ledger path of the step whose recorded effect no longer matches. */
      path: string;
      /** The version the step was recorded under. */
      from: string;
      /** The version the turn was resumed under. */
      to: string;
      /** Why it stopped, when that is not the change of the flow's version. */
      reason?: string;
    }
  | {
      /** An answer to a held tool call could not be taken (spec 08 § Held tool calls). */
      kind: 'hold_refused';
      callId: string;
      reason: string;
    }
  | {
      /**
       * A decision passed to `execute()` does not fit what the thread is waiting on:
       * no turn is stuck, or its action is the wrong kind for a decision with, or
       * without, a `callId` (spec 08 § Held tool calls, spec 23 § Versions).
       */
      kind: 'decision_refused';
      threadId: string;
      /** The action the decision carried. */
      action: string;
      reason: string;
    }
  | {
      /**
       * A change to an open graph's paths could not be made, and nothing changed (spec 03
       * § Adding Paths).
       */
      kind: 'paths_refused';
      threadId: string;
      /** The id of the `inParallel` the change was for. */
      parallel: string;
      code: PathsRefusal;
      reason: string;
    }
  | {
      /** A verify's `act` threw; the run is recorded with the failure as evidence (spec 37). */
      kind: 'verify_act_failed';
      stepId: string;
      cause: Error;
      /** The recorded verification run, when it could be stored. */
      run?: BlobRef;
    }
  | {
      /**
       * Cassette replay diverged from the recorded session, hit a blocked live call
       * under `strict: true`, or hit an unreplayable stateful/effect prefix (spec 39).
       */
      kind: 'replay_diverged';
      threadId: string;
      path?: string;
      stepId?: string;
      reason:
        | 'missing'
        | 'step_changed'
        | 'request_changed'
        | 'schema_changed'
        | 'unconsumed_entries'
        | 'unconsumed_turns'
        | 'live_call_blocked'
        | 'effect_prefix_required'
        | 'stateful_prefix_required'
        | 'steer_unsupported';
      diff?: {
        expected: unknown;
        actual: unknown;
      };
    };
