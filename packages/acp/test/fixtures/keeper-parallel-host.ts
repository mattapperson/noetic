/**
 * A durable harness whose turn works with two keeper agents on parallel paths. Run as a
 * script (`<dir> <mode> <b>`), it is a host to crash: it sends `slow`, which its agents
 * finish on their own. With `b` = `waits` the second path never gets to its agent.
 */

import { fileURLToPath } from 'node:url';
import { AgentHarness, inParallel, runCode, step } from '@noetic-tools/core';
import type { ContextData, Step, SubprocessAdapter } from '@noetic-tools/types';
import { createLocalSubprocessAdapter } from '../../../platform-node/src/local-subprocess-adapter';
import { customAcpAgent } from '../../src/agents';
import { fileStorage } from './file-storage';

export type ParallelMode = 'all' | 'settle' | 'race';

const AGENT = fileURLToPath(new URL('./keeper-agent.ts', import.meta.url));

function agentStep(dir: string, id: string): Step<ContextData, string, string> {
  return step.acpAgent<ContextData, string, string>({
    id,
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
    prompt: 'slow',
  });
}

function parallel(
  mode: ParallelMode,
  paths: Array<Step<ContextData, string, string> | Array<Step<ContextData, string, string>>>,
): Step<ContextData, string, string> {
  if (mode === 'race') {
    return inParallel<ContextData, string, string>({
      id: 'both',
      mode,
      paths,
    });
  }
  if (mode === 'all') {
    return inParallel<ContextData, string, string>({
      id: 'both',
      mode,
      paths,
      merge: (results) => results.join(),
    });
  }
  return inParallel<ContextData, string, string>({
    id: 'both',
    mode,
    paths,
    merge: (results) =>
      results
        .map((result) => (result.status === 'fulfilled' ? result.value : result.status))
        .join(),
  });
}

export function parallelHost(
  dir: string,
  mode: ParallelMode,
  {
    subprocess = createLocalSubprocessAdapter(),
    beforeB = Promise.resolve(),
  }: {
    subprocess?: SubprocessAdapter;
    beforeB?: Promise<void>;
  } = {},
): AgentHarness {
  return new AgentHarness({
    name: 'parallel',
    params: {},
    environment: {
      storage: {
        adapter: fileStorage(dir),
      },
      subprocess,
    },
    agentGraph: parallel(mode, [
      agentStep(dir, 'a'),
      [
        runCode<ContextData, string, string>({
          id: 'before-b',
          durable: false,
          execute: async (input) => {
            await beforeB;
            return input;
          },
        }),
        agentStep(dir, 'b'),
      ],
    ]),
  });
}

if (import.meta.main) {
  const [dir = '', mode, b] = process.argv.slice(2);
  await parallelHost(dir, mode === 'all' || mode === 'race' ? mode : 'settle', {
    beforeB: b === 'waits' ? new Promise(() => undefined) : undefined,
  }).execute('go', {
    threadId: 't',
    messageId: 'go',
  });
  setInterval(() => undefined, 1e3);
}
