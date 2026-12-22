import type { Context, Item } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';

/**
 * Recorded items, parsed through the context's item schemas, or null when one no longer
 * parses — a registry that changed since the run was recorded. The step then runs fresh
 * rather than half-replaying its history.
 */
export function parseRecordedItems<TContext>(
  ctx: Context<TContext>,
  raw: unknown[],
): Item[] | null {
  if (raw.length === 0) {
    return [];
  }
  try {
    return frameworkCast<Context>(ctx).itemSchemas?.parseMany(raw) ?? frameworkCast<Item[]>(raw);
  } catch {
    return null;
  }
}
