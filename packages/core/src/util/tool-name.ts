import type { Tool } from '@noetic-tools/types';

/**
 * Provider APIs (Anthropic via OpenRouter) enforce tool names match
 * `^[a-zA-Z0-9_-]{1,64}$`. Noetic's internal layer-tool names use `layerId/fn`
 * which contains a forbidden `/`. We translate to a wire-safe form only at
 * the SDK boundary; internal tool-name identity (and every codebase reference
 * to names like `plan/updatePrd`) is preserved.
 */
export function sanitizeToolNameForWire(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/** The name of the tool that stands for operation `op` of `connection`. */
export function toolNameOf(connection: string, op: string): string {
  return `${connection}_${sanitizeToolNameForWire(op)}`;
}

/** Match a wire tool name against both the original and the sanitised name. */
export function findTool(tools: ReadonlyArray<Tool>, wireName: string): Tool | undefined {
  return tools.find(
    (tool) => tool.name === wireName || sanitizeToolNameForWire(tool.name) === wireName,
  );
}
