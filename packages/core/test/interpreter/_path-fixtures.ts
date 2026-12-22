/** Paths, gates and harnesses shared by the `inParallel` path tests. */

import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/context';
import type {
  ContextData,
  DependentPath,
  DependentPathInput,
  NamedPath,
  SettleResult,
  StepRunCode,
  Steps,
} from '@noetic-tools/types';
import { isNoeticConfigError } from '@noetic-tools/types';
import { inParallel } from '../../src/builders/control-flow-builders';
import { runCode } from '../../src/builders/step-builders';
import { AgentHarness } from '../../src/harness/agent-harness';
import { createCheckpointStore } from '../../src/runtime/durable/checkpoint-store';
import { sleep } from '../_helpers';

export type Path = StepRunCode<ContextData, string, string>;
export type Named = NamedPath<ContextData, string, string>;
export type Dependent = DependentPath<ContextData, string, string>;
export type DependentInput = DependentPathInput<string, string>;

export interface Gate {
  promise: Promise<void>;
  open: () => void;
}

export function gate(): Gate {
  let open: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    promise,
    open: () => open(),
  };
}

/** A path that logs its start, waits for `until`, then gives its own id. */
export function path(id: string, log: string[], until?: Promise<void>): Path {
  return runCode({
    id,
    execute: async () => {
      log.push(id);
      await until;
      return `${id}-out`;
    },
  });
}

export function failing(id: string, log: string[]): Path {
  return runCode({
    id,
    execute: async () => {
      log.push(id);
      throw new Error(`${id} broke`);
    },
  });
}

/** A dependent path that logs its start and joins what it read from its dependencies. */
export function after(id: string, dependsOn: string[], log: string[]): Dependent {
  return {
    dependsOn,
    step: runCode<ContextData, DependentInput, string>({
      id,
      execute: async ({ outputs }) => {
        log.push(id);
        return `${id}(${Object.values(outputs).join(',')})`;
      },
    }),
  };
}

export function summary(results: SettleResult<string>[]): string {
  return results
    .map((r) =>
      r.status === 'skipped'
        ? `${r.stepId}:skipped<${r.failedDependency}`
        : `${r.stepId}:${r.status}`,
    )
    .join(' ');
}

export function bareHarness(): AgentHarness {
  return new AgentHarness({
    name: 'paths',
    params: {},
  });
}

export function durableHarness(storage: StorageAdapter): AgentHarness {
  return new AgentHarness({
    name: 'paths',
    params: {},
    environment: {
      storage: {
        adapter: storage,
        checkpointStore: createCheckpointStore({
          storage,
        }),
      },
    },
  });
}

export function settle(
  paths: Array<Steps<ContextData, string, string> | Named | Dependent>,
  concurrency?: number,
) {
  return inParallel<ContextData, string, string>({
    id: 'tasks',
    mode: 'settle',
    paths,
    concurrency,
    merge: summary,
  });
}

export function configCode(build: () => unknown): string | undefined {
  try {
    build();
  } catch (error) {
    assert(isNoeticConfigError(error));
    return error.code;
  }
  return undefined;
}

export async function eventually(done: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 2e3 && !(await done()); i += 1) {
    await sleep(1);
  }
  assert(await done());
}
