/** What tests read out of the items of a conversation. Runs outside `bun test` too. */

import type { Item } from '@noetic-tools/types';

/** The text of a message; empty for any other item. */
export function textOf(item: Item): string {
  return item.type === 'message'
    ? item.content.map((part) => ('text' in part ? part.text : '')).join('')
    : '';
}
