/**
 * Follows one message through a thread's event stream. The stream replays what the thread did
 * before, and carries the turns queued ahead of the message too: none of that answers it.
 */

import type { AgentHarnessContract, Item, SessionScope, StreamEvent } from '@noetic-tools/types';

/** An event of a harness, named without the harness's prefix. */
function nameOf(event: StreamEvent, agentName: string): string | undefined {
  const prefix = `${agentName}:`;
  return event.source === 'framework' && !event.scope && event.type.startsWith(prefix)
    ? event.type.slice(prefix.length)
    : undefined;
}

/** What tells that the turn took the message: it began with it, or was sent it as it ran. */
const CLAIMS: ReadonlySet<string | undefined> = new Set([
  'turn_started',
  // Another harness ended the turn, and this is all that comes of it here.
  'turn_replayed',
  'inbox_injected',
]);

/** The turn has not ended: a later one goes on with it, and says so by naming the message. */
const PAUSES: ReadonlySet<string | undefined> = new Set([
  'turn_parked',
  'turn_cut',
]);

const ENDINGS: ReadonlySet<string | undefined> = new Set([
  'turn_replayed',
  'turn_completed',
  'turn_aborted',
]);

function names(event: StreamEvent, messageId: string): boolean {
  const { messageIds } = event.data;
  return Array.isArray(messageIds) && messageIds.includes(messageId);
}

/** The events of the turn that has the message, up to the one that ends it. Throws when no turn is to have it. */
async function* eventsOf(
  events: AsyncIterable<StreamEvent>,
  agentName: string,
  messageId: string,
): AsyncIterable<StreamEvent> {
  let isOurs = false;
  for await (const event of events) {
    const name = nameOf(event, agentName);
    if (CLAIMS.has(name) && names(event, messageId)) {
      isOurs = true;
    }
    if (name === 'steer_dropped' && event.data.messageId === messageId) {
      throw new Error('The message was dropped before a turn took it.');
    }
    if (!isOurs) {
      continue;
    }
    yield event;
    if (ENDINGS.has(name)) {
      return;
    }
    isOurs = !PAUSES.has(name);
  }
}

/** Send `input`, and resolve the events of the turn that answers it. */
export async function executeAndFollow(
  harness: AgentHarnessContract,
  input: Item | string,
  scope: SessionScope | undefined,
): Promise<AsyncIterable<StreamEvent>> {
  const messageId = crypto.randomUUID();
  // Attached first: a harness keeps no events while nobody reads them.
  const iterator = harness.getFullStream(scope)[Symbol.asyncIterator]();
  try {
    await harness.execute(input, {
      ...scope,
      messageId,
    });
  } catch (error) {
    await iterator.return?.();
    throw error;
  }
  return eventsOf(
    {
      [Symbol.asyncIterator]: () => iterator,
    },
    harness.config.name,
    messageId,
  );
}
