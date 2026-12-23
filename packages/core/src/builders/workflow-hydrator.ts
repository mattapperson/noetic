/**
 * Converts a validated `WorkflowDocument` into a live `Step` tree.
 *
 * Each node kind maps to the corresponding builder (`callModel`, `inParallel`,
 * `loop`, etc.) so hydrated steps are indistinguishable from programmatic
 * ones — they register in the step registry, carry retry policies, etc.
 */

import type { ContextData } from '@noetic-tools/context';
import type { CustomItemMap, Step } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import type { WorkflowDocument } from '../schemas/workflow';
import {
  hydrateInParallelNode,
  hydrateSequenceNode,
  hydrateSpawnNode,
  hydrateSubflowNode,
  hydrateWithContextNode,
} from './workflow-child-nodes';
import { hydrateCallNode, hydrateWaitNode } from './workflow-connection-nodes';
import { checkDocumentConnections } from './workflow-connections';
import {
  hydrateConditionalNode,
  hydrateDecideNode,
  hydrateLoopNode,
  hydrateRouteSwitchNode,
  hydrateScheduleNode,
} from './workflow-control-nodes';
import { documentScope, everyDocumentItem } from './workflow-custom-items';
import type { HydrationContext, OpenGraphSite } from './workflow-hydration';
import { hydrateNode, registerNodeHydrators } from './workflow-hydration';
import { setOpenGraphs } from './workflow-open-graphs';
import {
  hydrateCallModelNode,
  hydrateComputeNode,
  hydrateExtractNode,
  hydrateInvokeToolNode,
} from './workflow-step-nodes';
import { hydrateAcpAgentNode, hydrateRunCodeNode } from './workflow-subprocess-nodes';
import { recordDocumentConnections } from './workflow-tool-entries';
import { hydrateVerifyNode } from './workflow-verify';

export type { HydrationContext } from './workflow-hydration';
export { hydrateNode, hydrateStepList } from './workflow-hydration';

//#region Handler Registry

registerNodeHydrators({
  callModel: hydrateCallModelNode,
  invokeTool: hydrateInvokeToolNode,
  runCode: hydrateRunCodeNode,
  compute: hydrateComputeNode,
  conditional: hydrateConditionalNode,
  decide: hydrateDecideNode,
  extract: hydrateExtractNode,
  routeSwitch: hydrateRouteSwitchNode,
  inParallel: hydrateInParallelNode,
  spawn: hydrateSpawnNode,
  withContext: hydrateWithContextNode,
  loop: hydrateLoopNode,
  sequence: hydrateSequenceNode,
  schedule: hydrateScheduleNode,
  subflow: hydrateSubflowNode,
  'acp-agent': hydrateAcpAgentNode,
  call: hydrateCallNode,
  wait: hydrateWaitNode,
  // Owned by the verification slice (spec 37); it hydrates `act` through `hydrateStepList`.
  verify: hydrateVerifyNode,
});

//#endregion

//#region Public API

/**
 * @internal
 * Hydrates a complete `WorkflowDocument` into a live `Step` tree. The root holds
 * no source: `hydrateWorkflow` gives a host one a harness can store, and a step
 * that hydrates as it runs needs none.
 *
 * @throws `NoeticConfigError` with code `CUSTOM_ITEM_MISMATCH` when `customItems` and the document give one name different types.
 * @throws `NoeticConfigError` with code `CONNECTION_UNKNOWN` when a node uses a connection the document's `connections` do not declare, or `CONNECTION_INVALID` when a node's connection is neither named nor implied, or a source entry is used beyond its events.
 */
export function hydrateDocument(
  doc: WorkflowDocument,
  ctx: HydrationContext,
  customItems?: CustomItemMap,
): Step<ContextData, string, string> {
  const connectionUses = checkDocumentConnections(doc);
  const openGraphs = new Map<string, OpenGraphSite>();
  const root = hydrateNode(doc.root, {
    ...ctx,
    documentScope: {},
    customItems: documentScope(doc, ctx.customItems, customItems),
    connections: doc.connections ?? {},
    connectionUses,
    openGraphs,
  });
  setOpenGraphs(root, () => openGraphs);
  // The root's dispatch accepts every item the document declares before anything
  // runs or replays; keyed by type, they cannot shadow the root's own names.
  root.customItems = {
    ...everyDocumentItem(doc),
    ...root.customItems,
  };
  recordDocumentConnections(frameworkCast<Step>(root), doc, ctx.mcp);
  return root;
}

//#endregion
