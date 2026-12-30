/** A JSON workflow whose graph takes additions, and hosts that come up on it over one storage. */

import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/context';
import type {
  DecisionItem,
  InParallelWorkflowNode,
  PathsItem,
  Tool,
  WorkflowDocument,
  WorkflowNode,
} from '@noetic-tools/types';
import { isNoeticError } from '@noetic-tools/types';
import { z } from 'zod';
import { tool } from '../../src/builders/tool-builder';
import { workflow } from '../../src/builders/workflow-step';
import { AgentHarness } from '../../src/harness/agent-harness';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { eventually } from './_path-fixtures';

export const THREAD = {
  threadId: 't',
};

export const swapStorage = (): StorageAdapter =>
  createInMemoryStorage({
    swap: true,
  });

/** What the world outside the graph looks like, and what the graph's paths did in it. */
export interface Outside {
  readonly log: string[];
  /** Tasks whose check passes. */
  readonly finished: Set<string>;
  /** What the check of a task waits for. */
  readonly gates: Map<string, Promise<void>>;
}

export const outside = (): Outside => ({
  log: [],
  finished: new Set(),
  gates: new Map(),
});

/** Checks a task, and throws while it is not done. */
function checkTool({ log, finished, gates }: Outside): Tool {
  return tool({
    name: 'check',
    description: 'Throws while the task is not done.',
    input: z.object({
      task: z.string(),
    }),
    output: z.string(),
    execute: async ({ task }) => {
      log.push(task);
      await gates.get(task);
      if (!finished.has(task)) {
        throw new Error(`${task} is not done`);
      }
      return `${task} is done`;
    },
  });
}

/** Notes what it was started with. */
export function beginTool({ log }: Outside): Tool {
  return tool({
    name: 'begin',
    description: 'Starts work.',
    input: z.object({
      name: z.string(),
      after: z.unknown().optional(),
    }),
    output: z.string(),
    execute: async ({ name, after }) => {
      log.push(after === undefined ? name : `${name}<${JSON.stringify(after)}`);
      return `began ${name}`;
    },
  });
}

/** A path that stands for a task done elsewhere. */
export const check = (task: string, dependsOn?: string[]): WorkflowNode => ({
  kind: 'invokeTool',
  id: task,
  toolName: 'check',
  args: {
    task,
  },
  ...(dependsOn && {
    dependsOn,
  }),
});

/** A path that starts something, given what the paths before it came to. */
export const begin = (name: string, dependsOn?: string[]): WorkflowNode => ({
  kind: 'invokeTool',
  id: name,
  toolName: 'begin',
  args: {
    name,
    ...(dependsOn && {
      after: {
        $expr: 'outputs',
      },
    }),
  },
  ...(dependsOn && {
    dependsOn,
  }),
});

export function openDocument(
  paths: WorkflowNode[] = [],
  more: Partial<InParallelWorkflowNode> = {},
): WorkflowDocument {
  return {
    version: 1,
    root: {
      kind: 'inParallel',
      id: 'tasks',
      mode: 'settle',
      onFailure: 'hold',
      open: true,
      merge: 'results',
      paths,
      ...more,
    },
  };
}

export interface HostOptions {
  readonly document?: WorkflowDocument;
  readonly tools?: Tool[];
  readonly params?: Record<string, unknown>;
  readonly autoWake?: boolean;
  readonly now?: () => number;
}

/** A process coming up over `storage`. */
export function host(
  storage: StorageAdapter,
  world: Outside,
  opts: HostOptions = {},
): AgentHarness {
  return new AgentHarness({
    name: 'open',
    params: opts.params ?? {},
    now: opts.now,
    agentGraph: workflow({
      id: 'flow',
      document: opts.document ?? openDocument(),
      tools: opts.tools ?? [
        checkTool(world),
        beginTool(world),
      ],
    }),
    environment: {
      storage: {
        adapter: storage,
        lease: {
          waitMs: 0,
        },
        park: {
          graceMs: 20,
          autoWake: opts.autoWake ?? false,
        },
      },
    },
  });
}

export const adding = (key: string, ...add: WorkflowNode[]): PathsItem => ({
  type: 'noetic:paths',
  parallel: 'tasks',
  key,
  add,
});

export const CLOSE: PathsItem = {
  type: 'noetic:paths',
  parallel: 'tasks',
  close: true,
};

export const dropping = (...drop: string[]): PathsItem => ({
  type: 'noetic:paths',
  parallel: 'tasks',
  drop,
});

export const complete = (callId: string, output: unknown): DecisionItem => ({
  type: 'noetic:decision',
  callId,
  output,
});

export async function statuses(harness: AgentHarness): Promise<string> {
  const paths = (await harness.getStoredThread('t'))?.paths ?? [];
  return paths.map(({ id, status }) => `${id}:${status}`).join(' ');
}

export async function parks(harness: AgentHarness): Promise<void> {
  await eventually(async () => (await harness.getStoredThread('t'))?.turn?.parked !== undefined);
}

export async function reaches(harness: AgentHarness, expected: string): Promise<void> {
  for (let i = 0; i < 300 && (await statuses(harness)) !== expected; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(await statuses(harness), expected);
}

/** Starts the graph's turn, and waits until its graph is there to be added to. */
export async function started(harness: AgentHarness): Promise<AgentHarness> {
  await harness.execute('go', THREAD);
  await parks(harness);
  return harness;
}

/** Why the item was refused: `code: reason`. */
export async function refusal(harness: AgentHarness, item: PathsItem): Promise<string> {
  try {
    const { status } = await harness.execute(item, THREAD);
    return status;
  } catch (error) {
    assert(isNoeticError(error));
    assert(error.noeticError.kind === 'paths_refused');
    return `${error.noeticError.code}: ${error.noeticError.reason}`;
  }
}

export async function resultText(harness: AgentHarness): Promise<string> {
  return (await harness.getAgentResponse(THREAD)).text;
}

/** Storage whose process is gone from its `dieAt`th write on. */
export function mortal(
  storage: StorageAdapter,
  life: {
    writes: number;
    dieAt: number;
  },
): StorageAdapter {
  const never = <T>(): Promise<T> => new Promise<T>(() => {});
  const alive = (): boolean => life.writes < life.dieAt;
  const read = <T>(run: () => Promise<T>): Promise<T> => (alive() ? run() : never());
  const write = <T>(run: () => Promise<T>): Promise<T> => {
    life.writes += 1;
    return alive() ? run() : never();
  };
  return {
    get: (key) => read(() => storage.get(key)),
    list: (prefix) => read(() => storage.list(prefix)),
    set: (key, value) => write(() => storage.set(key, value)),
    delete: (key) => write(() => storage.delete(key)),
    swap: (key, prev, next) => write(() => storage.swap?.(key, prev, next) ?? never()),
    swapGuarded: (request) => write(() => storage.swapGuarded?.(request) ?? never()),
    ...(storage.deleteIf && {
      deleteIf: (request) => write(() => storage.deleteIf?.(request) ?? never()),
    }),
  };
}
