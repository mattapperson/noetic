/** The tool pool a run offers its steps: the flow's tools, the harness's, its connections' and its layers'. */

import type { AgentHarnessContract, Context, ContextData, Step, Tool } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import type { ConnectionGate } from './connection-gate';
import { resolveLayerTools } from './deps/context';
import { collectAllTools, deduplicateTools, runRootOf } from './deps/interpreter';
import type { TurnTools } from './session';

//#region Types

export interface RunToolsOptions {
  readonly harness: AgentHarnessContract;
  /** Harness-wide tools, offered on every run. */
  readonly harnessTools: ReadonlyArray<Tool>;
  readonly connections: ConnectionGate;
}

//#endregion

//#region Public API

export class RunTools {
  readonly #options: RunToolsOptions;

  constructor(options: RunToolsOptions) {
    this.#options = options;
  }

  /** The tools a session turn offers: its own first (one named like another replaces it), then the flow's, the harness's and its connections'. */
  setForTurn(ctx: Context, tools: TurnTools): void {
    const stepTools = tools.graph ? collectAllTools(tools.graph) : [];
    this.set(ctx, [
      ...tools.turn,
      ...stepTools,
      ...this.#options.harnessTools,
      ...tools.connections,
    ]);
  }

  /** The tools a run a host started offers, when its context has none yet. */
  async setForRun<I, O>(root: Step<ContextData, I, O>, ctx: Context): Promise<void> {
    const { connections, harnessTools } = this.#options;
    // A root run is its own turn: it attaches the entries its steps list.
    const connectionTools =
      ctx.parent === null
        ? await connections.openTurn(ctx, undefined, frameworkCast<Step>(root))
        : connections.tools(runRootOf(ctx).id);
    this.set(ctx, [
      ...collectAllTools(root),
      ...harnessTools,
      ...connectionTools,
    ]);
  }

  /**
   * Attaches the entries a graph built mid-turn lists (a JSON document a step
   * hydrates) and adds their tools to `ctx`'s pool for this run only, so the
   * rest of the turn keeps the tool set — and the prompt cache — it started
   * with. Returns what restores the pool.
   */
  async attachGraph(root: Step, ctx: Context): Promise<(() => void) | undefined> {
    const tools = await this.#options.connections.attachGraph(runRootOf(ctx), root);
    if (!tools) {
      return undefined;
    }
    const pool = frameworkCast<{
      unifiedTools?: ReadonlyArray<Tool>;
    }>(ctx);
    const before = pool.unifiedTools;
    pool.unifiedTools = deduplicateTools([
      ...(before ?? []),
      ...tools,
    ]);
    return () => {
      pool.unifiedTools = before;
    };
  }

  /** Resolves layer-provided tools and merges with step tools into ctx.unifiedTools. */
  private set(ctx: Context, stepTools: Tool[]): void {
    const layers = ctx.layers;
    const layerTools =
      layers && layers.length > 0 ? resolveLayerTools(layers, this.#options.harness, ctx) : [];
    const allTools = deduplicateTools([
      ...stepTools,
      ...layerTools,
    ]);
    if (allTools.length > 0) {
      const impl = frameworkCast<{
        unifiedTools: ReadonlyArray<Tool>;
      }>(ctx);
      impl.unifiedTools = allTools;
    }
  }
}

//#endregion
