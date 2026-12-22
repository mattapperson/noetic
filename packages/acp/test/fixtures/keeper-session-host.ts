/**
 * A durable harness whose thread hands every message to the keeper agent. Run as a
 * script (`<dir>`), it is a host to crash: it sends `hold`, which the agent works on
 * until it is cancelled.
 */

import { fileURLToPath } from 'node:url';
import { AgentHarness, step } from '@noetic-tools/core';
import { createLocalSubprocessAdapter } from '../../../platform-node/src/local-subprocess-adapter';
import { customAcpAgent } from '../../src/agents';
import { fileStorage } from './file-storage';

const AGENT = fileURLToPath(new URL('./keeper-agent.ts', import.meta.url));

export function sessionHost(dir: string): AgentHarness {
  return new AgentHarness({
    name: 'left-agent',
    params: {},
    environment: {
      storage: {
        adapter: fileStorage(dir),
      },
      subprocess: createLocalSubprocessAdapter(),
    },
    agentGraph: step.acpAgent({
      id: 'code',
      agent: customAcpAgent({
        agentId: 'left',
        command: process.execPath,
        args: [
          AGENT,
        ],
        env: {
          KEEPER_AGENT_PIDS: `${dir}.pids`,
        },
      }),
      tools: [],
      prompt: (ctx) => JSON.stringify(ctx.itemLog.items.at(-1)),
    }),
  });
}

if (import.meta.main) {
  await sessionHost(process.argv[2] ?? '').execute('hold', {
    threadId: 't',
    messageId: 'hold',
  });
}
