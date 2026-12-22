/** Puts the items the provider's stream never carries onto the item stream. */

import type { Context, Item } from '@noetic-tools/types';
import { emitFrameworkEvent, getBroadcaster } from '../runtime/broadcaster-utils';

//#region Types

type SdkDeltaType = 'response.output_text.delta' | 'response.reasoning.delta';

//#endregion

//#region Helpers

function idOf(item: Item): string | undefined {
  return 'id' in item && typeof item.id === 'string' ? item.id : undefined;
}

/** The `text` of a message or reasoning part, when it has one. */
function textOf(part: unknown): string {
  return part && typeof part === 'object' && 'text' in part && typeof part.text === 'string'
    ? part.text
    : '';
}

function isOutputText(part: unknown): boolean {
  return Boolean(part && typeof part === 'object' && 'type' in part && part.type === 'output_text');
}

/** The non-empty texts a live stream would have sent for `item`, and the event they came as. */
function streamedTexts(item: Item):
  | {
      type: SdkDeltaType;
      texts: string[];
    }
  | undefined {
  if (item.type === 'message' && item.role === 'assistant' && Array.isArray(item.content)) {
    return {
      type: 'response.output_text.delta',
      texts: item.content.filter(isOutputText).map(textOf).filter(Boolean),
    };
  }
  if (item.type === 'reasoning' && 'summary' in item && Array.isArray(item.summary)) {
    return {
      type: 'response.reasoning.delta',
      texts: [
        item.summary.map(textOf).join(''),
      ].filter(Boolean),
    };
  }
  return undefined;
}

//#endregion

//#region Public API

export class ModelItemEvents {
  constructor(private readonly agentName: string) {}

  /**
   * Broadcast a framework-authored item so `getItemStream` carries it — tool
   * results and injected messages never appear in the SDK stream. Emitted
   * unconditionally: item streaming, like the SDK item events, is not subject
   * to `step.emit` filtering.
   */
  appended(ctx: Context | undefined, item: Item): void {
    emitFrameworkEvent({
      broadcaster: getBroadcaster(ctx),
      agentName: this.agentName,
      eventType: 'item_appended',
      data: {
        item,
      },
    });
  }

  /** Broadcast `items`, leaving out those whose id is in `sent`. */
  restaged(ctx: Context | undefined, items: readonly Item[], sent: Set<string>): void {
    for (const item of items) {
      const id = idOf(item);
      if (id !== undefined) {
        if (sent.has(id)) {
          continue;
        }
        sent.add(id);
      }
      this.appended(ctx, item);
    }
  }

  /** Emit replayed model items on the broadcaster: `item_appended` plus synthetic text/reasoning deltas (with `itemId`, no `outputIndex`). */
  replayed(ctx: Context | undefined, items: readonly Item[]): void {
    const broadcaster = getBroadcaster(ctx);
    for (const item of items) {
      this.appended(ctx, item);
      const streamed = broadcaster && streamedTexts(item);
      if (!streamed) {
        continue;
      }
      for (const delta of streamed.texts) {
        broadcaster.emit({
          source: 'sdk',
          type: streamed.type,
          data: {
            itemId: idOf(item) ?? 'cassette',
            delta,
          },
        });
      }
    }
  }
}

//#endregion
