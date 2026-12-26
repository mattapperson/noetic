/** What the hosts of `_two-hosts.ts` keep in storage, and where. */

import type { DecisionItem, PathsItem } from '@noetic-tools/types';
import { z } from 'zod';
import { SETTLED } from './_turn-offers';

export const RecordSchema = z.looseObject({
  term: z.number().optional(),
  items: z.array(z.unknown()).default([]),
  steers: z
    .array(
      z.looseObject({
        id: z.string(),
      }),
    )
    .default([]),
  done: z
    .array(
      z.looseObject({
        executionId: z.string(),
        messageIds: z.array(z.string()),
        steers: z.array(z.string()).optional(),
      }),
    )
    .default([]),
  unanswered: z
    .array(
      z.looseObject({
        id: z.string(),
        status: z.string(),
      }),
    )
    .default([]),
  turn: z
    .looseObject({
      executionId: z.string(),
      messageIds: z.array(z.string()),
      startedBy: z.string().optional(),
      parked: z.unknown().optional(),
      stuck: z.unknown().optional(),
      restart: z.literal(true).optional(),
      stopped: z.unknown().optional(),
      answerReady: z.literal(true).optional(),
      resourceId: z.string().optional(),
      takenSteers: z.array(z.string()).optional(),
      sentAgain: z.array(z.string()).optional(),
      decided: z
        .array(
          z.looseObject({
            of: z.string(),
            begun: z.boolean().optional(),
          }),
        )
        .optional(),
    })
    .optional(),
});
export type StoredRecord = z.infer<typeof RecordSchema>;

export const LeaseSchema = z.looseObject({
  holder: z.string(),
  term: z.number(),
  heldUntil: z.number(),
});

/** What is stored of a tool call that waits for a person. */
export const HeldSchema = z.looseObject({
  nonce: z.string().optional(),
  resolution: z
    .looseObject({
      action: z.string().optional(),
    })
    .optional(),
  answerId: z.string().optional(),
  spent: z.boolean().optional(),
  taken: z.boolean().optional(),
  /** Nobody can answer it any more: a host that died was about to delete it. */
  closed: z.boolean().optional(),
});
export type StoredHold = z.infer<typeof HeldSchema>;

/** Whether a person can still answer the call, as `pending()` says. */
export function isOpen(call: unknown): boolean {
  const { data } = HeldSchema.safeParse(call);
  return data !== undefined && data.resolution === undefined && !data.closed && !data.spent;
}

/** What is stored of a path of the open graph. */
export const PathSchema = z.looseObject({
  callId: z.string(),
  id: z.string(),
  state: z.string(),
  decided: z
    .looseObject({
      argsHash: z.string(),
    })
    .optional(),
  isNews: z.boolean().optional(),
});

export type StoredPath = z.infer<typeof PathSchema>;

/** What is stored of the open graph itself. */
export const GraphSchema = z.looseObject({
  nonce: z.string().optional(),
  revision: z.number(),
  heard: z.number().default(0),
  isNews: z.boolean().optional(),
  closed: z.boolean().optional(),
  pending: z
    .looseObject({
      add: z
        .looseObject({
          key: z.string(),
        })
        .optional(),
    })
    .optional(),
});

/** What is stored of an addition to the graph that was made. */
export const AdditionSchema = z.looseObject({
  revision: z.number(),
});

/** It may keep what those who were asked said (`answersIn`). */
const ClearedSchema = z.looseObject({
  cleared: z.literal(true),
  writeId: z.string(),
});

/** What is left of a record of a graph that was cleared. To a reader it is as if deleted. */
export const isCleared = (value: unknown): boolean => ClearedSchema.safeParse(value).success;

/** The keys of the changes to the graph, as `TurnOffers` knows them. */
export const CLOSED = 'close';
export const addition = (key: string): string => `add:${key}`;

export const SESSION_KEY = 'session:t';
export const FLOW_KEY = /^execution:([^:]+):flow$/;
export const HELD_KEY = /^execution:([^:]+):held:(.+)$/;
export const PATH_KEY = /^execution:([^:]+):path:(.+)$/;
export const GRAPH_KEY = /^execution:([^:]+):graph:(.+)$/;
export const ADDITION_KEY = /^execution:([^:]+):addition:/;

/** What `items` decide, as `TurnOffers` knows it. */
export function keysOf(items: ReadonlyArray<DecisionItem | PathsItem>): string[] {
  return items.map((each) => {
    if (each.type === 'noetic:paths') {
      return 'add' in each ? addition(each.key) : CLOSED;
    }
    return 'callId' in each && each.callId !== undefined ? each.callId : SETTLED;
  });
}
