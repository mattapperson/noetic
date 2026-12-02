import type { ContextLayer } from '@noetic-tools/context';
import type { AcpSessionPolicy, Context, Item } from '@noetic-tools/types';
import { NoeticConfigError, walkWorkflow } from '@noetic-tools/types';
import { z } from 'zod';
import type { SpawnWorkflowNode, WorkflowDocument } from '../schemas/workflow';

/** @public The owning scope of a workflow's peer contexts. */
export interface WorkflowContextScope {
  account: string;
  workspace: string;
  agent: string;
  conversation: string;
}

export const WorkflowContextScopeSchema: z.ZodType<WorkflowContextScope> = z.object({
  account: z.string(),
  workspace: z.string(),
  agent: z.string(),
  conversation: z.string(),
});

export function sameScope(a: WorkflowContextScope, b: WorkflowContextScope): boolean {
  return (
    a.account === b.account &&
    a.workspace === b.workspace &&
    a.agent === b.agent &&
    a.conversation === b.conversation
  );
}

/** @public Ensure a durable sweep will wake work accepted for a context or its caller. */
export type EnsureContextWake = (threadId: string) => Promise<boolean>;

/** @public Named context bindings for a stored JSON workflow. */
export interface WorkflowContexts {
  scope: WorkflowContextScope;
  entries: ReadonlyMap<
    string,
    {
      generation: string;
      layers: readonly string[];
      /** Explicit additional input Items, with stable IDs on replay. */
      items?: (input: string, caller: Context) => readonly Item[];
      /** Completed transcript policies keyed by ACP agent ID. */
      transcripts?: ReadonlyMap<string, NonNullable<AcpSessionPolicy['transcript']>>;
    }
  >;
  ensureWake: EnsureContextWake;
}

/** The live bindings a stored workflow can resolve on wake. */
export interface ContextBindings {
  contexts?: WorkflowContexts;
  layers?: ReadonlyMap<string, ContextLayer>;
}

export interface NamedSpawn {
  readonly key: string;
  readonly generation: string;
  readonly scope: WorkflowContextScope;
  readonly contexts: WorkflowContexts;
  readonly document: WorkflowDocument;
  readonly workflows?: ReadonlyMap<string, WorkflowDocument>;
  readonly wrapper?: string;
  readonly ensureWake: EnsureContextWake;
  readonly items?: (input: string, caller: Context) => readonly Item[];
  current(): boolean;
}

const spawns = new WeakMap<object, NamedSpawn>();
const liveBindings = new WeakMap<WorkflowContexts, WorkflowContexts>();

export function trackContextBindings(snapshot: WorkflowContexts, live: WorkflowContexts): void {
  liveBindings.set(snapshot, liveBindings.get(live) ?? live);
}

/** Reject a cycle in the registered peer-to-peer call graph before any entry runs. */
export function checkSpawnCycles(
  doc: WorkflowDocument,
  workflows: ReadonlyMap<string, WorkflowDocument> | undefined,
): void {
  const edges = new Map<string, Set<string>>();
  for (const spawn of peerSpawns(doc.root, workflows)) {
    const targets = edges.get(spawn.context) ?? new Set<string>();
    edges.set(spawn.context, targets);
    for (const child of peerSpawns(spawn.child, workflows)) {
      targets.add(child.context);
    }
  }
  for (const [start, targets] of edges) {
    const seen = new Set<string>();
    const pending = [
      ...targets,
    ];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      if (next === start) {
        throw new NoeticConfigError({
          code: 'INVALID_WORKFLOW_CONTEXT',
          message: `Named spawns form a cycle through context '${start}'.`,
          hint: 'Send asynchronously through a channel when two peer turns need to call each other.',
        });
      }
      if (!seen.has(next)) {
        seen.add(next);
        pending.push(...(edges.get(next) ?? []));
      }
    }
  }
}

export function namedSpawnOf(step: object): NamedSpawn | undefined {
  return spawns.get(step);
}

/** Bind a named spawn to the child document it will run and the context it selects. */
export function bindNamedSpawn({
  step,
  node,
  doc,
  bindings,
  workflows,
  wrapper,
}: {
  step: object;
  node: SpawnWorkflowNode;
  doc: WorkflowDocument | undefined;
  bindings: ContextBindings;
  workflows?: ReadonlyMap<string, WorkflowDocument>;
  wrapper?: string;
}): void {
  const key = node.context;
  if (key === undefined) {
    return;
  }
  const config = bindings.contexts;
  const entry = config?.entries.get(key);
  if (!config || !entry?.generation.trim() || !doc) {
    throw contextError(node, key, 'names an unknown or retired context');
  }
  if (node.durable === false || node.execution?.durable === false) {
    throw contextError(node, key, 'needs a durable step');
  }
  if (node.layers || node.subprocess || node.steers === 'forward') {
    throw contextError(node, key, 'must use the context bindings for layers and execution');
  }
  if (entry.layers.some((layer) => !bindings.layers?.has(layer))) {
    throw contextError(node, key, 'uses a layer that is not registered');
  }
  const scope = {
    ...config.scope,
  };
  const { generation } = entry;
  spawns.set(step, {
    key,
    generation,
    scope,
    contexts: config,
    document: {
      ...doc,
      root: node.child,
    },
    workflows,
    wrapper,
    ensureWake: config.ensureWake,
    items: entry.items,
    current: () => {
      const live = liveBindings.get(config) ?? config;
      return sameScope(scope, live.scope) && live.entries.get(key)?.generation === generation;
    },
  });
}

function* peerSpawns(
  root: WorkflowDocument['root'],
  workflows: ReadonlyMap<string, WorkflowDocument> | undefined,
): Generator<
  SpawnWorkflowNode & {
    context: string;
  }
> {
  const pending = [
    root,
  ];
  const seen = new Set<WorkflowDocument['root']>();
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (seen.has(next)) {
      continue;
    }
    seen.add(next);
    for (const node of walkWorkflow(next)) {
      if (node.kind === 'spawn' && node.context !== undefined) {
        yield {
          ...node,
          context: node.context,
        };
      }
      if (node.kind === 'subflow' && node.ref !== undefined) {
        const named = workflows?.get(node.ref);
        if (!named) {
          throw new NoeticConfigError({
            code: 'UNKNOWN_WORKFLOW_REFERENCE',
            message: `Subflow '${node.ref}' is not in the stored workflow's bindings.`,
            hint: 'Register each subflow before creating a workflow with named contexts.',
          });
        }
        pending.push(named.root);
      }
    }
  }
}

function contextError(node: SpawnWorkflowNode, key: string, reason: string): NoeticConfigError {
  return new NoeticConfigError({
    code: 'INVALID_WORKFLOW_CONTEXT',
    message: `Spawn '${node.id}' ${reason}: '${key}'.`,
    hint: 'Register the context generation and layers on the workflow before running it.',
  });
}
