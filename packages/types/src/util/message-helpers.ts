import type { LLMResponse, TokenUsage } from '../types/common';
import type { Context } from '../types/context';
import type { ExecuteInput, InputMessageItem, Item, MessageItem } from '../types/items';

interface UsageMutableContext extends Context {
  tokens: TokenUsage;
  cost: number;
  billedCost: number;
}

function canTrackUsage(ctx: Context): ctx is UsageMutableContext {
  const desc = Object.getOwnPropertyDescriptor(ctx, 'stepCount');
  return desc !== undefined && desc.writable !== false;
}

export function isAssistantMessage(item: unknown): item is MessageItem {
  return (
    typeof item === 'object' &&
    item !== null &&
    'type' in item &&
    item.type === 'message' &&
    'role' in item &&
    item.role === 'assistant'
  );
}

/** @public Input message item narrowed to the `user` role. */
export type UserMessageItem = InputMessageItem & {
  readonly role: 'user';
};

export function isUserMessage(item: unknown): item is UserMessageItem {
  return (
    typeof item === 'object' &&
    item !== null &&
    'type' in item &&
    item.type === 'message' &&
    'role' in item &&
    item.role === 'user'
  );
}

/**
 * @internal Whether a message says nothing: its text is blank and it holds no other
 * content. Only user messages can be empty; a tool result or a custom item says
 * something by being there. Whitespace is blank, since Anthropic refuses a request
 * whose text is only that, and the thread's history would carry it into every later one.
 * The one rule `execute()` refuses by, for a host to check with before it saves a message.
 */
export function isEmptyMessage(input: ExecuteInput): boolean {
  if (typeof input === 'string') {
    return input.trim() === '';
  }
  const items = Array.isArray(input)
    ? input
    : [
        input,
      ];
  return items.every(
    (item) =>
      isUserMessage(item) &&
      item.content.every((part) => part.type === 'input_text' && part.text.trim() === ''),
  );
}

export function isOutputText(part: { type: string }): part is {
  type: 'output_text';
  text: string;
} {
  return part.type === 'output_text';
}

/** True for any content part carrying a string `text` field (input_text, output_text, …). */
export function isTextPart(part: { type: string }): part is {
  type: string;
  text: string;
} {
  return 'text' in part && typeof part.text === 'string';
}

/** Extracts assistant/output text from items for context buffering (one string per message). */
export function collectOutputText(items: ReadonlyArray<Item>): string[] {
  return items
    .filter(isAssistantMessage)
    .map((i) =>
      i.content
        .filter(isOutputText)
        .map((c: { text: string }) => c.text)
        .join(''),
    )
    .filter((t) => t.length > 0);
}

/**
 * Extracts text from INPUT items for context buffering: concatenates the text
 * content parts of message items (user `input_text` and any text parts) and
 * appends the `output` of `function_call_output` (tool result) items. Empty
 * strings are dropped.
 */
export function collectInputText(items: ReadonlyArray<Item>): string[] {
  const texts: string[] = [];
  for (const item of items) {
    if (item.type === 'message') {
      let text = '';
      for (const part of item.content) {
        if (isTextPart(part)) {
          text += part.text;
        }
      }
      if (text.length > 0) {
        texts.push(text);
      }
      continue;
    }
    if (item.type === 'function_call_output' && item.output.length > 0) {
      texts.push(item.output);
    }
  }
  return texts;
}

export function createMessage(text: string, role: 'user' | 'developer'): InputMessageItem {
  return {
    id: crypto.randomUUID(),
    status: 'completed',
    type: 'message',
    role,
    content: [
      {
        type: 'input_text',
        text,
      },
    ],
  };
}

export function extractAssistantText(items: ReadonlyArray<Item>): string {
  const lastMsg = items.findLast(isAssistantMessage);

  if (!lastMsg) {
    return '';
  }

  return (
    lastMsg.content
      ?.filter(isOutputText)
      ?.map((c: { text: string }) => c.text)
      ?.join('') ?? ''
  );
}

/** Naive token estimate: ~4 chars per token */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** The most tokens one image, file, audio or video part is estimated to cost. */
const MAX_MEDIA_TOKENS = 4096;

const MEDIA_PART_TYPES: ReadonlySet<unknown> = new Set([
  'input_image',
  'input_file',
  'input_audio',
  'input_video',
]);

function isMediaPart(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    MEDIA_PART_TYPES.has(value.type)
  );
}

/**
 * @internal
 * Estimate an item's tokens from its serialized form. Media sent inline is base64
 * that a model never reads as text, so a media part costs a fixed amount at most:
 * priced by its length, one recording would push the whole history out of the budget.
 */
export function estimateItemTokens(item: Item): number {
  let mediaTokens = 0;
  const text = JSON.stringify(item, (_key, value: unknown) => {
    if (!isMediaPart(value)) {
      return value;
    }
    const tokens = estimateTokens(JSON.stringify(value));
    if (tokens <= MAX_MEDIA_TOKENS) {
      return value;
    }
    mediaTokens += MAX_MEDIA_TOKENS;
    return undefined;
  });
  return estimateTokens(text) + mediaTokens;
}

/** @public One unit of spend to charge to a context: a model call, or any other billed work. */
export interface UsageCharge {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  /** Output tokens spent on reasoning, already in `outputTokens`. */
  reasoningTokens?: number;
  /** USD the work cost. */
  cost?: number;
  /** USD actually paid now. Defaults to `cost`; 0 for work replayed from a recorded run. */
  billedCost?: number;
}

function addCharge(ctx: UsageMutableContext, charge: UsageCharge): void {
  ctx.tokens.input += charge.inputTokens;
  ctx.tokens.output += charge.outputTokens;
  ctx.tokens.total += charge.inputTokens + charge.outputTokens;
  // Only write `cached` when the charge actually carried a figure. Defaulting
  // a missing report to 0 would erase the `RoundUsage` invariant that
  // `undefined` means "this provider says nothing about caching" — callers that
  // steer on cache behaviour could no longer tell that from "nothing was
  // cached".
  if (charge.cachedTokens !== undefined) {
    ctx.tokens.cached = (ctx.tokens.cached ?? 0) + charge.cachedTokens;
  }
  if (charge.reasoningTokens !== undefined) {
    ctx.tokens.reasoning = (ctx.tokens.reasoning ?? 0) + charge.reasoningTokens;
  }
  if (charge.cost) {
    ctx.cost = ctx.cost + charge.cost;
  }
  const billed = charge.billedCost ?? charge.cost;
  if (billed) {
    ctx.billedCost = ctx.billedCost + billed;
  }
}

function usageParentOf(ctx: Context): Context | null {
  return ctx.usageParent !== undefined ? ctx.usageParent : ctx.parent;
}

/**
 * @public Charge `charge` to `ctx` and to every ancestor on its `usageParent`
 * chain. Charging at the moment of spend — rather than merging a child's
 * totals into its parent when the child settles — is what keeps spend from a
 * failed spawn, a fork path, or an abandoned `race` loser from being lost, and
 * lets `until.maxCost` / `checkBudget` on an ancestor see siblings' spend live.
 * Use this, not direct writes to `ctx.cost`, for any billed work outside a
 * model call; a direct write stays on that one context.
 */
export function recordUsage(ctx: Context, charge: UsageCharge): void {
  // The chain is acyclic for every ContextImpl (parents are fixed at
  // construction); the guard only protects against a hand-rolled Context.
  const seen = new Set<Context>();
  for (let current: Context | null = ctx; current && !seen.has(current); ) {
    seen.add(current);
    if (canTrackUsage(current)) {
      addCharge(current, charge);
    }
    current = usageParentOf(current);
  }
}

/** Accumulate token usage and cost from an LLM response onto a context and its usage ancestors. */
export function trackUsage(ctx: Context, response: LLMResponse): void {
  recordUsage(ctx, {
    ...response.usage,
    cost: response.cost,
    billedCost: response.billedCost,
  });
}
