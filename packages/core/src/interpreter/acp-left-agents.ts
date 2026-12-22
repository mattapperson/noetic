/**
 * Agents a turn left running when its host went away, or let go of them for the
 * turn's next attempt (spec 27 § A local agent outlives its host). Once the turn is
 * dropped nobody attaches to them again, so the host that drops it stops them.
 */

import type {
  AcpReattachHandle,
  AdapterSet,
  StorageAdapter,
  SubprocessAdapter,
} from '@noetic-tools/types';
import { AcpSessionRecordSchema } from './acp-resume';
import { pendingEntryKey } from './connection-steps';

//#region Types

/** An agent an unfinished step can be resumed on, as the step's session record names it. */
export interface LeftAgent {
  readonly agentId: string;
  readonly sessionId: string;
  readonly handle: AcpReattachHandle;
  /** The harness subprocess adapter it was started through; the default without one. */
  readonly subprocess: string | undefined;
}

//#endregion

//#region Helpers

/** How long stopping one agent may take before it is given up. */
const STOP_LEFT_AGENT_MS = 1e4;

async function attachAndStop(
  adapters: AdapterSet<SubprocessAdapter>,
  agent: LeftAgent,
  signal: AbortSignal,
): Promise<void> {
  const link = await adapters.get(agent.subprocess).open?.({
    signal,
    whenHostExits: 'stop',
  });
  if (!link) {
    return;
  }
  try {
    const transport = await link.attach?.(agent.handle);
    await transport?.close();
  } finally {
    await link.close();
  }
}

//#endregion

//#region Public API

/** The agents the unfinished steps of `executionId` have on record. Empty when storage cannot say. */
export async function leftAgentsOf(
  storage: StorageAdapter,
  executionId: string,
): Promise<LeftAgent[]> {
  try {
    const keys = await storage.list(pendingEntryKey(executionId, ''));
    const rows = await Promise.all(
      keys
        .filter((key) => key.endsWith('/acp-session'))
        .map((key) => storage.get<unknown>(key).catch(() => null)),
    );
    return rows.flatMap((row) => {
      const record = AcpSessionRecordSchema.safeParse(row).data;
      return record?.reattach
        ? [
            {
              agentId: record.agentId,
              sessionId: record.sessionId,
              handle: record.reattach,
              subprocess: record.subprocess,
            },
          ]
        : [];
    });
  } catch {
    return [];
  }
}

/**
 * Stop `agent`, best-effort: one that is gone, out of reach or slow to answer is given
 * up. Never rejects.
 */
export async function stopLeftAgent(
  adapters: AdapterSet<SubprocessAdapter>,
  agent: LeftAgent,
): Promise<void> {
  const giveUp = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      giveUp.abort();
      resolve();
    }, STOP_LEFT_AGENT_MS);
  });
  await Promise.race([
    attachAndStop(adapters, agent, giveUp.signal).catch(() => undefined),
    late,
  ]);
  clearTimeout(timer);
}

//#endregion
