import type { FrameworkStreamEvent, SdkStreamEvent, StreamEvent } from '@noetic-tools/types';
import { parseDataUrl } from '@noetic-tools/types';
import type { ChatStreamChunk } from './chat-types';

export interface StreamToChatChunksOptions {
  /**
   * The `messageId` passed to `harness.execute()`. The translator waits for
   * the `turn_started` (or mid-turn `inbox_injected`) event carrying this id,
   * so replayed events from earlier turns and concurrent turns are skipped.
   * When several queued messages coalesce into one turn, only the FIRST id in
   * the batch claims it — the other handlers' translators end without
   * emitting, so the shared reply is posted exactly once. A `steer_dropped`
   * for this id also ends the translator without emitting.
   *
   * A turn that parks is not over: the stream stays open, and when the turn is
   * woken it starts again under a new turn id with the same message ids, which
   * the translator follows to its end. A message delivered again after its turn
   * finished (`turn_replayed`) yields the recorded answer and ends.
   */
  messageId: string;
  /** Renders a task-card title for a tool call. Default: the tool name. */
  taskTitle?: (toolName: string, callId: string) => string;
  /** Inserted between assistant messages within one turn. Default: blank line. */
  separator?: string;
  /**
   * Renders the notice posted when a turn aborts; return `null` to post
   * nothing. The default deliberately omits the abort reason — it is a raw
   * internal error message, not something to show a chat channel.
   */
  abortNotice?: (reason: string) => string | null;
}

type TurnClaim =
  | {
      kind: 'ours';
      turnId: string | null;
    }
  | {
      kind: 'foreign';
    }
  | {
      kind: 'dropped';
    }
  | {
      /** The message's turn finished earlier: this is the answer it gave. */
      kind: 'replayed';
      text: string;
    }
  | {
      kind: 'none';
    };

/** The turn being translated, and what its reply has shown so far. */
interface FollowedTurn {
  /** null after an `inbox_injected` claim: end at the NEXT turn boundary, whatever its id. */
  id: string | null;
  /** The turn parked: it goes on, under a new turn id, when it is woken. */
  parked: boolean;
  emittedText: boolean;
  pendingSeparator: boolean;
  /** Tool calls started but not yet completed — flushed at the turn boundary. */
  readonly openCalls: Map<string, string>;
}

/**
 * Translate a harness event stream into Chat SDK stream chunks: text deltas
 * pass through as strings, tool calls become `task_update` cards, and the
 * stream ends at the turn boundary — `thread.post()` resolves only when the
 * iterable terminates.
 */
export async function* streamToChatChunks(
  events: AsyncIterable<StreamEvent>,
  options: StreamToChatChunksOptions,
): AsyncIterable<string | ChatStreamChunk> {
  const separator = options.separator ?? '\n\n';
  const taskTitle = options.taskTitle ?? ((toolName: string) => toolName);
  const abortNotice = options.abortNotice ?? (() => '_(turn aborted)_');
  /** The turn answering the message, once an event claims it. */
  let turn: FollowedTurn | undefined;

  for await (const event of events) {
    // A nested agent's output is not the reply (spec 08 § Nested agents).
    if (event.scope) {
      continue;
    }
    if (!turn) {
      const claim = matchClaim(event, options.messageId);
      if (claim.kind === 'none') {
        continue;
      }
      if (claim.kind === 'ours') {
        turn = followTurn(claim.turnId);
        continue;
      }
      if (claim.kind === 'replayed' && claim.text) {
        yield claim.text;
      }
      return;
    }
    const answer = turn.parked ? matchClaim(event, options.messageId) : undefined;
    if (answer?.kind === 'replayed') {
      yield* replayedChunks(turn, answer.text, separator, taskTitle);
      return;
    }
    if (followParking(turn, event, options.messageId)) {
      continue;
    }
    const chunks =
      event.source === 'sdk'
        ? modelChunks(event, turn, separator)
        : toolCallChunks(event, turn, taskTitle);
    for (const chunk of chunks) {
      yield chunk;
    }
    const ending = turnEnding(event, turn.id);
    if (!ending) {
      continue;
    }
    yield* flushOpenCalls(turn.openCalls, taskTitle, ending);
    if (ending === 'error') {
      const reason = typeof event.data.reason === 'string' ? event.data.reason : 'aborted';
      const notice = abortNotice(reason);
      if (notice) {
        yield `${turn.emittedText ? separator : ''}${notice}`;
      }
    }
    return;
  }
}

/** Another host ended the turn, and nothing of what it streamed came here: its answer did. */
function* replayedChunks(
  turn: FollowedTurn,
  text: string,
  separator: string,
  taskTitle: (toolName: string, callId: string) => string,
): Iterable<string | ChatStreamChunk> {
  yield* flushOpenCalls(turn.openCalls, taskTitle, 'complete');
  if (text) {
    yield `${turn.emittedText ? separator : ''}${text}`;
  }
}

function followTurn(id: string | null): FollowedTurn {
  return {
    id,
    parked: false,
    emittedText: false,
    pendingSeparator: false,
    openCalls: new Map(),
  };
}

/**
 * Keeps up with a turn that parks and is woken. True when `event` has no more
 * to say: it parked or woke the turn, or it came while the turn was parked.
 */
function followParking(turn: FollowedTurn, event: StreamEvent, messageId: string): boolean {
  if (turn.parked) {
    // Only the woken turn is ours; another turn's events in between are not.
    const woken = wokenTurnId(event, messageId);
    if (woken !== undefined) {
      turn.parked = false;
      turn.id = woken;
    }
    return true;
  }
  const isPaused = hasEventName(event, 'turn_parked') || hasEventName(event, 'turn_cut');
  if (isPaused && matchesTurn(event, turn.id)) {
    turn.parked = true;
    return true;
  }
  return false;
}

/** The text a model's event adds to the reply. */
function modelChunks(event: SdkStreamEvent, turn: FollowedTurn, separator: string): string[] {
  if (event.type === 'response.output_text.delta' && typeof event.data.delta === 'string') {
    const chunks = turn.pendingSeparator
      ? [
          separator,
          event.data.delta,
        ]
      : [
          event.data.delta,
        ];
    turn.pendingSeparator = false;
    turn.emittedText = true;
    return chunks;
  }
  // A later assistant message in the same turn (e.g. after a tool round)
  // would otherwise concatenate onto the previous one without a break.
  if (event.type === 'response.output_item.added' && isMessageItem(event.data.item)) {
    turn.pendingSeparator = turn.emittedText;
  }
  // An image an agent answered with: a chat message names it, as it did
  // before images were their own items.
  const image =
    event.type === 'response.output_item.done' ? imageMediaType(event.data.item) : undefined;
  if (image === undefined) {
    return [];
  }
  // Its own line, after any text before it.
  const chunk = turn.emittedText ? `\n\n[image: ${image}]` : `[image: ${image}]`;
  turn.emittedText = true;
  return [
    chunk,
  ];
}

/** The task card a tool call's start or end posts. */
function toolCallChunks(
  event: FrameworkStreamEvent,
  turn: FollowedTurn,
  taskTitle: (toolName: string, callId: string) => string,
): ChatStreamChunk[] {
  const started = hasEventName(event, 'tool_call_started');
  if (!started && !hasEventName(event, 'tool_call_completed')) {
    return [];
  }
  const call = readToolCall(event);
  if (!call) {
    return [];
  }
  if (started) {
    turn.openCalls.set(call.callId, call.name);
    return [
      taskUpdate(call, taskTitle, 'in_progress'),
    ];
  }
  turn.openCalls.delete(call.callId);
  return [
    taskUpdate(call, taskTitle, event.data.error === true ? 'error' : 'complete'),
  ];
}

/** How `event` ends the turn, as the status its open tool calls take; undefined when it does not. */
function turnEnding(event: StreamEvent, turnId: string | null): 'complete' | 'error' | undefined {
  if (!matchesTurn(event, turnId)) {
    return undefined;
  }
  if (hasEventName(event, 'turn_completed')) {
    return 'complete';
  }
  return hasEventName(event, 'turn_aborted') ? 'error' : undefined;
}

/** The id of the turn `event` starts, when it is the woken turn of `messageId`. */
function wokenTurnId(event: StreamEvent, messageId: string): string | null | undefined {
  if (!hasEventName(event, 'turn_started')) {
    return undefined;
  }
  const ids = event.data.messageIds;
  if (!Array.isArray(ids) || !ids.includes(messageId)) {
    return undefined;
  }
  return readTurnId(event);
}

function matchClaim(event: StreamEvent, messageId: string): TurnClaim {
  if (hasEventName(event, 'turn_replayed')) {
    const ids = event.data.messageIds;
    if (Array.isArray(ids) && ids.includes(messageId)) {
      return {
        kind: 'replayed',
        text: typeof event.data.text === 'string' ? event.data.text : '',
      };
    }
  }
  if (hasEventName(event, 'turn_started')) {
    return claimFromIds(event.data.messageIds, messageId, readTurnId(event));
  }
  // A steer ('between-rounds' or 'next-item') lands mid-turn and never
  // appears in a turn_started; the injection event is its claim, and the
  // running turn's boundary (whatever its id) is its end.
  if (hasEventName(event, 'inbox_injected')) {
    return claimFromIds(event.data.messageIds, messageId, null);
  }
  // A layer can drop a steer; no turn will ever answer it.
  if (hasEventName(event, 'steer_dropped') && event.data.messageId === messageId) {
    return {
      kind: 'dropped',
    };
  }
  return {
    kind: 'none',
  };
}

function claimFromIds(ids: unknown, messageId: string, turnId: string | null): TurnClaim {
  if (!Array.isArray(ids) || !ids.includes(messageId)) {
    return {
      kind: 'none',
    };
  }
  if (ids[0] !== messageId) {
    return {
      kind: 'foreign',
    };
  }
  return {
    kind: 'ours',
    turnId,
  };
}

function readTurnId(event: StreamEvent): string | null {
  return typeof event.data.turnId === 'string' ? event.data.turnId : null;
}

function matchesTurn(event: StreamEvent, turnId: string | null): boolean {
  return turnId === null || event.data.turnId === turnId;
}

function taskUpdate(
  call: {
    name: string;
    callId: string;
  },
  taskTitle: (toolName: string, callId: string) => string,
  status: 'in_progress' | 'complete' | 'error',
): ChatStreamChunk {
  return {
    type: 'task_update',
    id: call.callId,
    title: taskTitle(call.name, call.callId),
    status,
  };
}

function* flushOpenCalls(
  openCalls: Map<string, string>,
  taskTitle: (toolName: string, callId: string) => string,
  status: 'complete' | 'error',
): Iterable<ChatStreamChunk> {
  for (const [callId, name] of openCalls) {
    yield taskUpdate(
      {
        name,
        callId,
      },
      taskTitle,
      status,
    );
  }
  openCalls.clear();
}

/**
 * Framework event types are prefixed with the harness `config.name`
 * (`myagent:turn_started`), so matching is on the suffix.
 */
function hasEventName(event: StreamEvent, name: string): boolean {
  return event.source === 'framework' && event.type.endsWith(`:${name}`);
}

function readToolCall(event: FrameworkStreamEvent): {
  name: string;
  callId: string;
} | null {
  const { name, callId } = event.data;
  if (typeof name !== 'string' || typeof callId !== 'string') {
    return null;
  }
  return {
    name,
    callId,
  };
}

function isMessageItem(item: unknown): boolean {
  return typeof item === 'object' && item !== null && 'type' in item && item.type === 'message';
}

/** An agent's image item's media type, from its data-URL result; undefined for anything else. */
function imageMediaType(item: unknown): string | undefined {
  if (
    typeof item !== 'object' ||
    item === null ||
    !('type' in item) ||
    item.type !== 'image_generation_call'
  ) {
    return undefined;
  }
  const result = 'result' in item ? item.result : undefined;
  return typeof result === 'string' ? parseDataUrl(result)?.mimeType : undefined;
}
