/**
 * The graphs of a JSON workflow that take paths while they are open: `inParallel` nodes with
 * `open: true` (spec 03 § Adding Paths). What is added is a node like any other of its
 * document, so it is checked and hydrated as one: with the tools, agents and connections the
 * document has, and no others.
 */

import type { ContextData } from '@noetic-tools/context';
import type { Step, WorkflowDocument, WorkflowNode } from '@noetic-tools/types';
import {
  hasOpenGraph,
  NoeticConfigError,
  WorkflowDocumentSchema,
  WorkflowNodeSchema,
  walkWorkflow,
} from '@noetic-tools/types';
import { expressionErrors } from '../expression/check';
import { checkDocumentConnections } from './workflow-connections';
import type { HydrationContext, OpenGraphSite } from './workflow-hydration';
import { hydrateNode, replayOnly } from './workflow-hydration';
import { outputSchemaErrors } from './workflow-output';

//#region Types

/** Gives the open graphs of a flow's document, by the id of their node. */
type OpenGraphs = () => ReadonlyMap<string, OpenGraphSite>;

//#endregion

//#region Helpers

const graphsOfSteps = new WeakMap<object, OpenGraphs>();

function invalidAddition(message: string): NoeticConfigError {
  return new NoeticConfigError({
    code: 'WORKFLOW_VALIDATION_FAILED',
    message,
    hint: 'An added path is a node like those the document has in the graph.',
  });
}

function parseNode(raw: unknown): WorkflowNode {
  const parsed = WorkflowNodeSchema.safeParse(raw);
  if (parsed.success) {
    return parsed.data;
  }
  const [issue] = parsed.error.issues;
  const id = typeof raw === 'object' && raw !== null && 'id' in raw ? ` '${raw.id}'` : '';
  throw invalidAddition(
    `Node${id} is not valid: ${[
      issue?.path.join('.'),
      issue?.message,
    ]
      .filter((part) => part)
      .join(': ')}`,
  );
}

/** The added nodes as a document of their own, for the checks a document goes through. */
function documentOf(nodes: ReadonlyArray<WorkflowNode>, ctx: HydrationContext): WorkflowDocument {
  const parsed = WorkflowDocumentSchema.safeParse({
    version: 1,
    ...(ctx.connections && {
      connections: ctx.connections,
    }),
    root: {
      kind: 'sequence',
      id: 'added',
      steps: nodes.map((node) => ({
        ...node,
        // Names paths that are not here, so it is checked with the graph's.
        dependsOn: undefined,
      })),
    },
  });
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    throw invalidAddition(issue?.message ?? 'The nodes are not valid.');
  }
  return parsed.data;
}

/**
 * The nodes that hydrate only once the step around them runs: the bodies of `each` and of
 * inline subflows. A document's own are left to that; an addition is refused for them now.
 *
 * @throws `NoeticConfigError` for a subflow that names no workflow it could run.
 */
function lateNodes(root: WorkflowNode, { workflows }: HydrationContext): WorkflowNode[] {
  return [
    ...walkWorkflow(root),
  ].flatMap((node) => {
    if (node.kind === 'inParallel' && node.each) {
      return [
        node.each,
      ];
    }
    if (node.kind !== 'subflow') {
      return [];
    }
    if (node.document) {
      return [
        node.document.root,
      ];
    }
    const target = workflows?.get(node.ref ?? '');
    if (!target) {
      throw invalidAddition(
        `Subflow node '${node.id}' runs '${node.ref}', which is not registered.`,
      );
    }
    if (hasOpenGraph(target.root)) {
      throw openNotAllowed(`Subflow node '${node.id}' runs a workflow with an 'open' inParallel`);
    }
    return [];
  });
}

//#endregion

//#region Public API

/** The site of the open graph whose nodes hydrate under `ctx`. */
export function openGraphSite(ctx: HydrationContext): OpenGraphSite {
  const hydrate = (node: WorkflowNode): Step<ContextData, string, string> =>
    hydrateNode(node, {
      ...ctx,
      openGraphs: undefined,
      connectionUses: checkDocumentConnections(
        documentOf(
          [
            node,
          ],
          ctx,
        ),
      ),
    });
  return {
    open(path) {
      try {
        if (path.node === undefined) {
          throw invalidAddition(`The workflow no longer has the path '${path.id}'.`);
        }
        return hydrate(parseNode(path.node));
      } catch (error) {
        return replayOnly(path, error, ctx);
      }
    },
    check(raw) {
      const nodes = raw.map(parseNode);
      const { root } = documentOf(nodes, ctx);
      const problems = [
        ...expressionErrors(root),
        ...outputSchemaErrors(root),
      ];
      if (problems.length > 0) {
        throw invalidAddition(problems.join(' '));
      }
      for (const node of walkWorkflow(root)) {
        // The harness accepts the items of a log by what its flow declared when it was built.
        if (
          node.customItems !== undefined ||
          (node.kind === 'subflow' && node.document?.customItems !== undefined)
        ) {
          throw invalidAddition(
            `Node '${node.id}' declares customItems, which only the document can.`,
          );
        }
      }
      return {
        nodes,
        steps: [
          ...nodes,
          ...lateNodes(root, ctx),
        ].map(hydrate),
      };
    },
  };
}

/** Says where the open graphs of `step`, which runs a document, are found. */
export function setOpenGraphs(step: object, graphs: OpenGraphs): void {
  graphsOfSteps.set(step, graphs);
}

/** The open graphs of the document that `step` runs, by the id of their node. */
export function openGraphsOf(step: object): ReadonlyMap<string, OpenGraphSite> {
  return graphsOfSteps.get(step)?.() ?? new Map();
}

/**
 * Refuses an open graph in a document that others name as a subflow: it hydrates as it is
 * reached, under ids nobody outside knows.
 *
 * @throws `NoeticConfigError` with code `WORKFLOW_VALIDATION_FAILED`.
 */
export function checkSubflowGraphs(
  documents: Iterable<WorkflowDocument>,
  named: (ref: string) => WorkflowDocument | undefined,
): void {
  for (const { root } of documents) {
    for (const node of walkWorkflow(root)) {
      const target =
        node.kind === 'subflow' && node.ref !== undefined ? named(node.ref) : undefined;
      if (target && hasOpenGraph(target.root)) {
        throw openNotAllowed(`Subflow node '${node.id}' runs a workflow with an 'open' inParallel`);
      }
    }
  }
}

/** The error for an `open` graph where nobody could add to it. */
export function openNotAllowed(what: string): NoeticConfigError {
  return new NoeticConfigError({
    code: 'WORKFLOW_VALIDATION_FAILED',
    message: `${what}, which only the document a thread runs may have.`,
    hint: "Move the 'open' inParallel into the document of the harness's agentGraph.",
  });
}

//#endregion
