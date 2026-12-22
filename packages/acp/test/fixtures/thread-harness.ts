/** The harness both hosts of a thread run: one ACP step over the keeper agent. */

import { fileURLToPath } from 'node:url';
import { AgentHarness, step } from '@noetic-tools/core';
import type { AcpPermissionHandler, ContextData } from '@noetic-tools/types';
import { createLocalSubprocessAdapter } from '../../../platform-node/src/local-subprocess-adapter';
import { customAcpAgent } from '../../src/agents';
import { fileStorage } from './file-storage';

export function threadHarness(
  dir: string,
  onPermissionRequest: AcpPermissionHandler,
): AgentHarness {
  return new AgentHarness({
    name: 'kept-thread',
    params: {},
    agentGraph: step.acpAgent<ContextData, string, string>({
      id: 'code',
      agent: customAcpAgent({
        agentId: 'kept',
        command: process.execPath,
        args: [
          fileURLToPath(new URL('./keeper-agent.ts', import.meta.url)),
        ],
        env: {
          KEEPER_AGENT_LOG: `${dir}.log`,
        },
      }),
      prompt: 'steer, then confirm',
      tools: [],
      onPermissionRequest,
    }),
    environment: {
      storage: {
        adapter: fileStorage(dir),
      },
      subprocess: createLocalSubprocessAdapter(),
    },
  });
}
