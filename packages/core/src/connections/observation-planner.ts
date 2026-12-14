/**
 * A planner that asks a model (spec 35 § Observed connections). The model is
 * asked once per connection for a plan, as JSON; what it answers is parsed and
 * checked by the observer before anything is run, so nothing here trusts it.
 */

import type {
  CallModelRequest,
  LLMResponse,
  ObservationPlanner,
  ObservationPlannerModel,
  ObservationPlanRequest,
} from '@noetic-tools/types';
import { createMessage, extractAssistantText } from '@noetic-tools/types';

//#region Constants

const INSTRUCTIONS = `You write an observation plan: how to watch a system for new, changed and deleted records by calling its read operations on an interval. You do not call anything. Answer with one JSON object and nothing else.

The plan's shape:

{
  "version": 1,
  "collections": [
    {
      "name": "project",                    // what one record is: lowercase letters, digits, "_" or "-"; never "record"
      "list": { "op": "<operation>", "arguments": { } },   // the operation that lists the records, with any fixed arguments
      "items": "data.projects",             // dotted path to the array of records in its output; leave out when the output is the array
      "id": "id",                           // dotted path, in one record, to a string or number that identifies it for good
      "pagination": { "kind": "cursor", "argument": "cursor", "next": "nextCursor" },
                                            // or { "kind": "page", "argument": "page", "start": 1 }; leave out for a listing in one page
      "watch": ["status", "title"],         // optional: the only fields that count as a change
      "ignore": ["viewCount"],              // optional: fields that never count as a change (counters, "last seen" times)
      "complete": true,                     // true only when the listing returns every record there is, so a missing one is deleted
      "detail": { "op": "<operation>", "idArgument": "id" }  // optional: an operation that returns more about one record
    }
  ],
  "intervalMs": 300000                      // optional: how often to look
}

Rules:
- Name only operations from the list you are given. They are the connection's read operations; there are no others.
- Prefer a listing that returns the newest or most recently changed records, with arguments that keep it small.
- One collection per kind of record worth watching. If the triggers ask for "<name>.created", "<name>.updated" or "<name>.deleted", there must be a collection called <name>.
- Use "ignore" for fields that change without the record meaningfully changing.
- Set "complete" only when you are sure the listing is not filtered, capped or sampled.
- If nothing can be listed, answer {"version":1,"collections":[]}.`;

//#endregion

//#region Helpers

function ask(request: ObservationPlanRequest): string {
  const operations = request.operations.map((op) => ({
    name: op.name,
    description: op.description,
    inputSchema: op.inputSchema,
    outputSchema: op.outputSchema,
  }));
  return [
    `Connection: ${request.connection}`,
    `Events the triggers ask for: ${request.events.join(', ') || '(any change)'}`,
    ...(request.instructions.length > 0
      ? [
          `What the triggers' authors say:\n${request.instructions.map((text) => `- ${text}`).join('\n')}`,
        ]
      : []),
    `Read operations:\n${JSON.stringify(operations, null, 2)}`,
    ...(request.problems.length > 0
      ? [
          `Your last plan was refused:\n${request.problems.map((text) => `- ${text}`).join('\n')}\nWrite one that avoids this.`,
        ]
      : []),
  ].join('\n\n');
}

//#endregion

//#region Public API

/** A planner that asks `model` through `callModel`. Its answer is the model's text, checked by the caller. */
export function modelPlanner(
  callModel: (request: CallModelRequest) => Promise<LLMResponse>,
  model: ObservationPlannerModel,
): ObservationPlanner {
  return async (request) => {
    const response = await callModel({
      model: model.model,
      instructions: INSTRUCTIONS,
      items: [
        createMessage(ask(request), 'user'),
      ],
      ...(model.params
        ? {
            params: model.params,
          }
        : {}),
      emit: false,
    });
    return extractAssistantText(response.items);
  };
}

//#endregion
