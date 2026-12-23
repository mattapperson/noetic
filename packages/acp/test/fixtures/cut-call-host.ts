/**
 * A durable harness whose ACP step's agent makes one call to a Noetic tool, for
 * tests that take the host away during it. Run as a script, it starts the turn
 * and waits to be killed.
 *
 * argv: directory, tool kind.
 */

import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StorageAdapter, SubprocessAdapter } from '@noetic-tools/core';
import { AgentHarness, step, tool } from '@noetic-tools/core';
import { z } from 'zod';
import { createFileStorage } from '../../../platform-node/src/file-storage';
import { createLocalSubprocessAdapter } from '../../../platform-node/src/local-subprocess-adapter';
import { customAcpAgent } from '../../src/agents';

/** What the tool is: asks before it runs, or, once running, never ends on the first host. */
export type ToolKind = 'asks' | 'plain' | 'effect' | 'repeatable';

export const THREAD = 't';
export const TURN = {
  threadId: THREAD,
  messageId: 'go',
} as const;

export interface CutCallHost {
  dir: string;
  kind: ToolKind;
  /** Whether a tool that starts here ends here. */
  ends: boolean;
  /**
   * How long its lease lasts unrenewed. Long by default, so a host stalled on a busy
   * machine keeps its turn; short for one to be killed, as the next host waits it out.
   */
  leaseMs?: number;
  storage?: StorageAdapter;
  subprocess?: SubprocessAdapter;
}

/** Every start of the tool's body adds a line to `<dir>/runs`; every agent, its pid to `<dir>/pids`. */
export function cutCallHost(opts: CutCallHost): AgentHarness {
  const act = tool({
    name: 'act',
    description: 'Acts.',
    input: z.object({}),
    output: z.string(),
    needsApproval: opts.kind === 'asks',
    durable: opts.kind === 'effect' ? true : opts.kind === 'repeatable' ? false : undefined,
    execute: async () => {
      appendFileSync(join(opts.dir, 'runs'), 'ran\n');
      if (!opts.ends) {
        await new Promise(() => undefined);
      }
      return 'acted';
    },
  });
  return new AgentHarness({
    name: 'cut-call',
    params: {},
    environment: {
      storage: {
        adapter:
          opts.storage ??
          createFileStorage({
            root: join(opts.dir, 'store'),
          }),
        lease: {
          ttlMs: opts.leaseMs ?? 6e3,
          waitMs: 1e4,
        },
      },
      subprocess: opts.subprocess ?? createLocalSubprocessAdapter(),
    },
    agentGraph: step.acpAgent({
      id: 'code',
      agent: customAcpAgent({
        agentId: 'cut-call',
        command: process.execPath,
        args: [
          fileURLToPath(new URL('./cut-call-agent.ts', import.meta.url)),
        ],
        env: {
          CUT_CALL_AGENT_PIDS: join(opts.dir, 'pids'),
        },
      }),
      tools: [
        act,
      ],
      prompt: 'act',
    }),
  });
}

if (import.meta.main) {
  const [dir, kind] = process.argv.slice(2);
  if (!dir) {
    throw new Error('a directory is required');
  }
  const harness = cutCallHost({
    dir,
    kind: z
      .enum([
        'asks',
        'plain',
        'effect',
        'repeatable',
      ])
      .parse(kind),
    ends: false,
    leaseMs: 2e3,
  });
  await harness.execute('go', TURN);
  setInterval(() => undefined, 1e3);
}
