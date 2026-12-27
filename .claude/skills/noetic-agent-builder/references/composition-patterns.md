# Noetic Composition Patterns

## Pattern: Extract invoice fields

Use a JSON workflow node to pull a known set of fields out of a document. A following `compute` node can use `answers.total.value` directly. Configure the harness to use OpenRouter.

```json
{
  "kind": "extract",
  "id": "invoice",
  "state": { "from": "turn" },
  "fields": {
    "total": { "type": "number", "unit": "USD", "decimals": 2 },
    "due": { "type": "date", "instructions": "Payment due date" }
  }
}
```

## Pattern: Basic Agent (ReAct)

The simplest agent pattern. LLM calls tools in a loop until done.

```typescript
import { AgentHarness, any, callModel, loop, until } from '@noetic-tools/core';

const agent = loop({
  id: 'react',
  steps: [
    callModel({
      id: 'assistant',
      model: 'anthropic/claude-sonnet-4-20250514',
      instructions: 'You are a helpful assistant.',
      tools: [searchTool, calculatorTool],
    }),
  ],
  until: any(until.noToolCalls(), until.maxSteps(10)),
});

const harness = new AgentHarness({ name: 'basic', agentGraph: agent, params: {} });
const result = await harness.execute('What is 2+2?');
```

## Pattern: Agent with Context Layers

Add context layers to give the agent persistent context across turns. Wrap the loop in a `spawn` boundary that carries the layers.

```typescript
const agent = spawn({
  id: 'coding-agent',
  child: loop({
    id: 'react',
    steps: [
      callModel({
        id: 'assistant',
        model: 'anthropic/claude-sonnet-4-20250514',
        instructions: 'You are a coding assistant.',
        tools: [readFile, writeFile, runTests],
      }),
    ],
    until: any(until.noToolCalls(), until.maxSteps(25)),
  }),
  context: [
    scratchpad({ scope: 'resource' }),
    observations({ bufferThreshold: 4_000 }),
    ...toolCalls(allTools),
  ],
});
```

### Agent with CLI Enhanced Prompts

The `@noetic-tools/cli` package provides enhanced prompt engineering layers. **The CLI is developed in a separate repository** (`github.com/mattapperson/noetic-internal`), so there is no `packages/cli` in this workspace — import from the published barrel, never from a `src/` subpath:

```typescript
import {
  promptEngineeringLayer,
  communicationStyleLayer,
  environmentContextLayer,
  toolGuidanceLayer,
  planningModeLayer,
} from '@noetic-tools/cli';

const agent = spawn({
  id: 'coding-agent',
  child: loop({
    id: 'react',
    steps: [
      callModel({
        id: 'assistant',
        model: 'anthropic/claude-sonnet-4-20250514',
        instructions: 'You are a coding assistant.',
        tools: codingTools,
      }),
    ],
    until: any(until.noToolCalls(), until.maxSteps(25)),
  }),
  context: [
    scratchpad({ scope: 'resource' }),
    observations({ bufferThreshold: 4_000 }),
    promptEngineeringLayer(),
    communicationStyleLayer(),
    environmentContextLayer({ config: agentConfig, shell: shellAdapter }),
    toolGuidanceLayer({ tools: codingTools, mode: 'normal' }),
    // Only include in planning mode:
    // planningModeLayer({ availableTools: codingTools, currentMode: 'planning' }),
  ],
});
```

All CLI enhanced layers use `execution` scope and `Slot.PROCEDURAL` (250). The harness factory in `@noetic-tools/cli` assembles them automatically; manual composition is only needed when building custom agents outside the CLI harness.

## Pattern: Agent with Steering

Use the steering layer to enforce policies on tool usage and model output.

```typescript
import { any, callModel, loop, spawn, steering, SteeringAction, until } from '@noetic-tools/core';

const agent = spawn({
  id: 'steered-agent',
  child: loop({
    id: 'react',
    steps: [
      callModel({
        id: 'assistant',
        model: 'anthropic/claude-sonnet-4-20250514',
        instructions: 'You are a helpful assistant.',
        tools: [searchTool, deleteTool, writeTool],
      }),
    ],
    until: any(until.noToolCalls(), until.maxSteps(25)),
  }),
  context: [
    steering({
      rules: [
        {
          id: 'deny-delete',
          appliesTo: ['beforeToolCall'],
          predicate: (params) => {
            if ('toolName' in params && params.toolName === 'delete') {
              return { action: SteeringAction.Deny, guidance: 'Deletion is not allowed' };
            }
            return { action: SteeringAction.Allow };
          },
        },
        {
          id: 'guide-search',
          appliesTo: ['beforeToolCall'],
          predicate: (params) => {
            if ('toolName' in params && params.toolName === 'search') {
              return { action: SteeringAction.Guide, guidance: 'Prefer specific queries' };
            }
            return { action: SteeringAction.Allow };
          },
        },
      ],
    }),
  ],
});
```

The steering layer runs at slot 90 (before all other context layers). `Deny` blocks execution, `Guide` injects feedback for retries, `Allow` proceeds normally.

## Pattern: Human Approval for Risky Tools

Mark the tool `needsApproval: true` and give the harness an approver. The approver runs after the `beforeToolCall` layers allow a call, and may park on a channel until a human answers.

```typescript
import { AgentHarness, channel, SteeringAction, tool } from '@noetic-tools/core';

const deleteTool = tool({
  name: 'delete',
  description: 'Delete a record',
  input: z.object({ id: z.string() }),
  output: z.object({ deleted: z.boolean() }),
  needsApproval: true,
  execute: async ({ id }) => ({ deleted: await db.delete(id) }),
});

const requests = channel('approval-requests', { schema: z.unknown(), mode: 'queue' });
const answers = channel('approval-answers', { schema: z.boolean(), mode: 'queue' });

const harness = new AgentHarness({
  name: 'ops',
  params: {},
  tools: [deleteTool],
  approveToolCall: async ({ toolName, toolArgs, ctx }) => {
    await ctx.harness.send(requests, { toolName, toolArgs }, ctx);
    return (await ctx.harness.recv(answers, ctx))
      ? { action: SteeringAction.Allow }
      : { action: SteeringAction.Deny, guidance: 'refused by operator' };
  },
});
```

A refused model-driven call comes back to the model as an error tool result; a refused `invokeTool` throws `steering_denied`. Without `approveToolCall`, a gated call is held until a decision passed to `harness.execute()` answers it.

## Pattern: Sub-Agent Delegation via Tools

Tools access `toolCtx.harness` to spawn sub-agents:

```typescript
const delegateTool = tool({
  name: 'delegate',
  description: 'Run a sub-agent for a specific task',
  input: z.object({ task: z.string() }),
  output: z.string(),
  execute: async (args, toolCtx) => {
    const subAgent = loop({
      id: 'sub-agent-loop',
      steps: [
        callModel({
          id: 'sub-agent-llm',
          model: 'anthropic/claude-sonnet-4-20250514',
          instructions: `Complete this task: ${args.task}`,
          tools: [searchTool],
        }),
      ],
      until: any(until.noToolCalls(), until.maxSteps(15)),
    });
    const spawnStep = spawn({ id: 'sub-agent', child: subAgent });
    return toolCtx.harness.run(spawnStep, args.task, toolCtx.ctx);
  },
});
```

When the sub-agent waits for an approval the turn parks. It then goes on with the tool's code from its start (same `idempotencyKey`) and the sub-agent where it was. Put the tool's own effects after the child, or pass them `toolCtx.idempotencyKey`. Leave `durable: true` off a tool whose only effect is its child: a person would be asked about the outer call too.

## Pattern: Async Background Agents

Launch sub-agents in the background, receive results via inbox channel:

```typescript
const inbox = channel('agent-inbox', { schema: z.string(), mode: 'queue' });
const handles = new Map<string, DetachedHandle<string>>();

const launchTool = tool({
  name: 'launch_agent',
  description: 'Launch a background sub-agent',
  input: z.object({ task: z.string() }),
  output: z.object({ agentId: z.string() }),
  execute: async (args, toolCtx) => {
    const subAgent = callModel({ id: 'bg-agent', model: '...', instructions: '...' });
    const handle = toolCtx.harness.detachedSpawn(subAgent, args.task, toolCtx.ctx);
    handles.set(handle.id, handle);

    // Notify inbox when done
    void handle.await().then((result) => {
      toolCtx.harness.send(inbox, `[Done] ${result}`, toolCtx.ctx);
    });

    return { agentId: handle.id };
  },
});

const agent = loop({
  id: 'orchestrator',
  steps: [callModel({ id: 'llm', model: '...', tools: [launchTool] })],
  until: any(until.noToolCalls(), until.maxSteps(10)),
  inbox,
  parkTimeout: 5e3,
});
```

## Pattern: Record a local ACP agent before launch

Save each handle in private storage under the job that owns it. When recovering a discarded job, retain its handle until shutdown is confirmed.

```ts
import { forgetKeeper, openLocalLink, stopKeeper, type KeeperHandle } from '@noetic-tools/acp/stdio';

declare function save(handle: KeeperHandle): Promise<void>;
declare function remove(handle: KeeperHandle): Promise<void>;

const link = await openLocalLink({
  keeperDirectory: './private/keepers',
  beforeKeeperStart: save,
  logDetachedStderr: false,
});

async function discard(handle: KeeperHandle) {
  const result = await stopKeeper(handle);
  if (result === 'unknown') return result;
  await remove(handle);
  forgetKeeper(handle);
  return result;
}
```

## Pattern: Verify-and-Retry (Ralph Wiggum)

Outer loop with verification wrapping an inner ReAct loop. Spawning the attempt gives each iteration a fresh context.

```typescript
const attempt = spawn({
  id: 'attempt',
  child: loop({
    id: 'attempt-loop',
    steps: [
      callModel({
        id: 'migrate',
        model: 'anthropic/claude-sonnet-4-20250514',
        instructions: 'Migrate all tests from Jest to Vitest.',
        tools: [shellTool, fileWriteTool, fileReadTool],
      }),
    ],
    until: any(until.noToolCalls(), until.maxSteps(20)),
  }),
});

const migrator = loop({
  id: 'verify-retry',
  steps: [attempt],
  until: any(
    until.verified(async (output) => {
      const result = await exec('bun test');
      return { pass: result.exitCode === 0, feedback: result.stderr };
    }),
    until.maxSteps(50),
  ),
});
```

## Pattern: Work Until a Model Says Done

An uncapped loop whose `until` is a decide step: a decision model reads each iteration's output and answers one boolean question. Yes stops; no or a refusal runs another iteration. Keep a `maxSteps` backstop beside it when an endless run would be costly.

```typescript
const isDone = decide({
  id: 'is-done',
  questions: { stop: { type: 'boolean', instructions: 'Is the migration complete and the suite green?' } },
});

const worker = loop({
  id: 'work-until-done',
  steps: [callModel({ id: 'step', model: 'anthropic/claude-sonnet-4-20250514', instructions: 'Take the next step.', tools })],
  until: any(until.maxSteps(200), isDone),
  maxIterations: Number.POSITIVE_INFINITY,
});
```

JSON form: `"until": { "kind": "decide", "id": "is-done", "questions": { "stop": { "type": "boolean", "instructions": "..." } } }` with `"maxIterations": "infinity"`.

## Pattern: Recursive Named Workflows

A named workflow may call itself through a `subflow` ref; a `conditional` picks the base case, and the steps before the recursive call compute its input. Depth is bounded by `maxRecursionDepth` (default 100).

```typescript
await parseAndRunWorkflow({
  json: { version: 1, root: { kind: 'subflow', id: 'top', ref: 'shrink' } },
  workflows: new Map([['shrink', {
    version: 1,
    root: { kind: 'sequence', id: 'body', steps: [
      { kind: 'callModel', id: 'step', instructions: 'Shorten the text by one sentence; reply DONE when one sentence is left.' },
      { kind: 'conditional', id: 'check',
        routes: [{ match: 'DONE', target: { kind: 'callModel', id: 'final', instructions: 'Return the text.' } }],
        default: { kind: 'subflow', id: 'again', ref: 'shrink' } },
    ] },
  }]]),
  maxRecursionDepth: 20,
  harness, ctx, tools: [], input: longText,
});
```

## Pattern: JSON Workflow with State

A JSON workflow can hold state and run until the state says to stop, with no model calls. A `compute` node turns its input into a new value with a [JSONata](https://docs.jsonata.org) expression; as a loop body, its output becomes the next iteration's input, so it carries a state object. An `{ "kind": "expr" }` until predicate tests that state exactly, and `"maxIterations": "infinity"` lifts the cap. Together they make the format Turing complete, so bound the run with budgets instead: put `maxDuration` or `maxCost` beside the test in an `any`, and abort the context if needed.

```typescript
const result = await parseAndRunWorkflow({
  json: {
    version: 1,
    root: {
      kind: 'loop',
      id: 'count',
      maxIterations: 'infinity',
      body: { kind: 'compute', id: 'step', expr: "{ 'n': n - 1, 'sum': sum + n }" },
      until: { kind: 'any', predicates: [
        { kind: 'expr', expr: 'n = 0' },
        { kind: 'maxDuration', duration: 60_000 },
      ] },
    },
  },
  harness, ctx, tools: [],
  input: JSON.stringify({ n: 4, sum: 0 }),
});
// '{"n":0,"sum":10}'
```

Rules worth knowing:

- Input is read as JSON when it parses, so `n` reads the previous output's `n` field.
- A `compute` result is written as JSON text (strings as-is, `null` as empty). A path that matches nothing fails with `EXPRESSION_FAILED` rather than giving empty output.
- Tests (route `expr`, until `expr`) must give a boolean: `true` passes; `false` or no value fails; anything else is `EXPRESSION_FAILED`. Write comparisons out (`count > 0`).
- Route on state with `{ "expr": "<JSONata>", "target": ... }` in place of `match` on a `conditional` route.
- Each evaluation runs under `timeout`/`depth`/`length` limits (`DEFAULT_EXPRESSION_LIMITS`; override with `expressionLimits`); past them is `EXPRESSION_LIMIT_EXCEEDED`. Syntax errors fail validation (`WORKFLOW_VALIDATION_FAILED`) before the run.
- Combine with recursive named workflows (above) for state that branches into sub-problems.

## Pattern: Parallel Research

Multiple agents research in parallel, results merged:

```typescript
const research = inParallel<string, string>({
  id: 'parallel-research',
  mode: 'all',
  paths: (input) => [
    spawn({ id: 'historical', child: callModel({ id: 'h', model: '...', instructions: 'Historical perspective' }) }),
    spawn({ id: 'technical', child: callModel({ id: 't', model: '...', instructions: 'Technical perspective' }) }),
    spawn({ id: 'societal', child: callModel({ id: 's', model: '...', instructions: 'Societal perspective' }) }),
  ],
  merge: (results) => results.map((r, i) => `## Perspective ${i + 1}\n\n${r}`).join('\n\n'),
});
```

## Pattern: Pipeline with Phases

Sequential processing stages using conditional + loop:

```typescript
let phase = 0;
const pipeline = loop({
  id: 'pipeline',
  steps: [conditional({
    id: 'router',
    route: () => {
      if (phase === 0) return normalizeStep;
      if (phase === 1) return analyzeStep;
      if (phase === 2) return formatStep;
      return null;
    },
  })],
  until: until.maxSteps(3),
  prepareNext: (output) => { phase++; return output; },
});
```

## Pattern: Decide and Route

Support-ticket triage. One `decide` call answers three typed questions, `routeSwitch` sends the ticket to a team by the choice answer, and low-confidence or refused answers go to a human (`uncertain` is required on the key form). `decisionsHistoryLayer` records the decision, so the team's `callModel` step sees it in its view.

```typescript
import {
  AgentHarness,
  callModel,
  context,
  decide,
  decisionsHistoryLayer,
  type InferContext,
  routeSwitch,
  runCode,
} from '@noetic-tools/core';

// The harness needs the same layer, so bind it once.
const decisions = decisionsHistoryLayer();
const layers = context([decisions]);
type Ctx = InferContext<typeof layers>;

// No type arguments: the questions are inferred, so the answers keep their literal types.
const triage = decide({
  id: 'triage',
  model: 'typesafe/jev-1.14',
  instructions: 'Support ticket triage.',
  questions: {
    team: {
      type: 'choice',
      instructions: 'Which team should handle this ticket?',
      choices: {
        billing: 'Refunds, invoices, plan changes',
        technical: 'Bugs, outages, errors',
        spam: 'Unsolicited or irrelevant',
      },
    },
    isUrgent: {
      type: 'boolean',
      instructions: 'Is the customer reporting downtime or severe frustration?',
      threshold: 0.7,
    },
    urgency: {
      type: 'score',
      instructions: 'How urgent is this ticket?',
      levels: [
        { label: 'low', description: 'Can wait days' },
        { label: 'medium', description: 'Needs an answer today' },
        { label: 'high', description: 'Drop everything' },
      ],
    },
  },
});

// The reply step's view includes the layer's summary:
//   Decisions so far:
//   - triage: team=billing (0.81), isUrgent=yes (0.92), urgency=medium (1.3)
const reply = (team: string) =>
  callModel<Ctx, string, string>({
    id: `reply-${team}`,
    model: 'openai/gpt-4o-mini',
    instructions: `You are on the ${team} team. Draft a reply. Match its tone to the urgency decided above.`,
  });

const humanReview = runCode<Ctx, string, string>({
  id: 'human-review',
  execute: async (ticket, ctx) => {
    const record = ctx.context.decisionsHistory.latest.triage;
    return `Queued for a human (${JSON.stringify(record?.answers)}): ${ticket}`;
  },
});

const dropSpam = runCode<Ctx, string, string>({
  id: 'drop-spam',
  execute: async () => 'Dropped as spam.',
});

const routeTicket = routeSwitch({
  id: 'route-ticket',
  decide: triage,
  on: 'team',
  cases: {                  // exactly one step per choice; a missing or extra key is a type error
    billing: reply('billing'),
    technical: reply('technical'),
    spam: dropSpam,
  },
  minConfidence: 0.6,       // below this, or on refusal, take `uncertain`
  uncertain: humanReview,   // required on the key form
});

const harness = new AgentHarness({
  name: 'support',
  params: {},
  contextLayers: [decisions],
  decisionModel: 'typesafe/jev-1.14', // default for decide steps that omit `model`
});
const ctx = harness.createContext();
// `answer` is typed `string`: the union of every case's output.
const answer = await harness.run(routeTicket, 'I was charged twice this month.', ctx);
```

Each case receives the original ticket text, not the answers. To combine answers, use the function form, which needs a `default`:

```typescript
const escalate = routeSwitch({
  id: 'escalate',
  decide: triage,
  on: (a) => (a.isUrgent.value && a.urgency.value >= 1.5 ? 'page' : 'queue'),
  cases: { page: humanReview, queue: routeTicket },
  default: routeTicket,     // a refusal also lands here unless `uncertain` is set
  // routeTicket runs triage again with the same input: it reuses these answers, no second model call
});
```

**Which router to pick:**

| Use | When |
|-----|------|
| `decide` + `routeSwitch` | The choice needs judgment about the content or context, and you want probabilities and a fallback for low confidence. Costs one decision-model call. |
| `semanticSwitch` | Labels alone are enough and volume is high. It matches by embedding similarity: one embedding call, no chat or decision model. |
| `conditional` | The route follows from code: a flag, a field, a counter. No model at all. Its `route` also gets `run`, for routes that must run a step to choose. |
| `aiCondition` | A single yes/no gate inside a `conditional` route. It is a one-question boolean decide. |

## Pattern: Tool-Owned State

Tools declare their own persistent state via `ToolContextDeclaration`. The agent harness materializes layers automatically:

```typescript
const todoContext: ToolContextDeclaration<TodoState> = {
  id: 'todos',  // shared across tools with the same id
  init: () => ({ items: [] }),
  recall: (state) => {
    if (!state.items.length) return null;
    return `<todos>\n${state.items.map(i => `- ${i.text}`).join('\n')}\n</todos>`;
  },
};

const writeTodosTool = tool({
  name: 'write_todos',
  input: z.object({ items: z.array(z.string()) }),
  output: z.array(z.string()),
  execute: async (args, toolCtx) => {
    const state = toolCtx.context.get<TodoState>('todos') ?? { items: [] };
    state.items.push(...args.items.map(text => ({ text })));
    toolCtx.context.set('todos', state);
    return args.items;
  },
  context: todoContext,
});

// Generate context layers from tool declarations
const layers = toolCalls([writeTodosTool, listTodosTool]);
```

## Pattern: Static Instructions

Load instruction files into the LLM context:

```typescript
const instructionsLayer = instructions({
  load: async () => {
    const text = await Bun.file('AGENTS.md').text();
    return text;
  },
  tag: 'instructions',
});
```

## Pattern: Function-Call Layer State

Let the LLM update context layer state by emitting function calls. The `store()` hook intercepts via `findFunctionCall()`. No tool schema is registered -- instruct the LLM in the system prompt.

```typescript
import { findFunctionCall, createMessage, estimateTokens, Slot } from '@noetic-tools/core';
import type { ContextLayer } from '@noetic-tools/core';

function notesLayer(): ContextLayer<{ notes: string[] }> {
  return {
    id: 'notes',
    name: 'Notes Layer',
    slot: Slot.PROCEDURAL,
    scope: 'thread',
    budget: { min: 100, max: 500 },
    hooks: {
      async init({ storage }) {
        const saved = await storage.get<{ notes: string[] }>('state');
        return { state: saved ?? { notes: [] } };
      },
      async recall({ state }) {
        if (!state.notes.length) return null;
        const content = `<notes>\n${state.notes.join('\n')}\n</notes>`;
        return {
          items: [createMessage(content, 'developer')],
          tokenCount: estimateTokens(content),
        };
      },
      async store({ newItems, state, storage }) {
        const args = findFunctionCall(newItems, 'saveNote');
        if (!args) return;
        const updated = { notes: [...state.notes, args.text as string] };
        await storage.set('state', updated);
        return { state: updated };
      },
    },
  };
}

// System prompt must instruct the LLM:
// "Call saveNote({ text: '...' }) to remember important observations."
```

The built-in `scratchpad()` uses this same pattern with its `scratchpad/update` function.

## Pattern: Custom Context Layer

Build a custom context layer for domain-specific needs:

```typescript
const entityLayer: ContextLayer<EntityState> = {
  id: 'entity-layer',
  name: 'Entity Layer',
  slot: Slot.ENTITY,
  scope: 'resource',
  hooks: {
    async init({ storage }) {
      const saved = await storage.get<EntityState>('state');
      return { state: saved ?? { entities: [] } };
    },
    async recall({ state }) {
      if (!state.entities.length) return null;
      return `<entities>\n${JSON.stringify(state.entities)}\n</entities>`;
    },
    async store({ newItems, state }) {
      // Extract entities from LLM response using findFunctionCall
      const args = findFunctionCall(newItems, 'updateEntities');
      if (!args) return;
      return { state: { ...state, entities: [...state.entities, ...args.entities] } };
    },
    async onSpawn({ parentState }) {
      return { childState: structuredClone(parentState) };
    },
  },
};
```

## Pattern: Anchoring a Large Layer for the Prompt Cache

A layer whose output is big and mostly stable belongs in the anchor band, ahead of history, where the prompt cache can hold it. Add `renderDelta` so the occasional change costs a few tokens at the end of the view instead of a full republish plus a re-billed window.

```typescript
const catalogLayer: ContextLayer<CatalogState> = {
  id: 'catalog',
  slot: Slot.RAG,
  scope: 'thread',
  placement: 'anchor',
  hooks: {
    async init({ storage }) {
      return { state: (await storage.get<CatalogState>('state')) ?? { entries: {} } };
    },
    async recall({ state }) {
      const body = Object.entries(state.entries)
        .map(([name, text]) => `## ${name}\n${text}`)
        .join('\n\n');
      return body ? `<catalog>\n${body}\n</catalog>` : null;
    },
    // Only the entries that moved, not the whole catalog.
    async renderDelta({ prevState, state }) {
      const changed = Object.keys(state?.entries ?? {}).filter(
        (name) => prevState?.entries[name] !== state?.entries[name],
      );
      if (changed.length === 0) return null;  // null falls back to a full republish
      return changed.map((name) => `## ${name}\n${state?.entries[name]}`).join('\n\n');
    },
  },
};
```

The counterpart: a layer whose `recall()` commits something must be `'live'`, because a pinned replay would throw that commit away. The runtime forces this anyway — declaring it just makes the intent readable.

```typescript
const feedbackLayer: ContextLayer<FeedbackState> = {
  id: 'feedback',
  slot: Slot.STEERING,
  scope: 'execution',
  placement: 'live',
  hooks: {
    async init() { return { state: { pending: [] } }; },
    async recall({ state }) {
      if (!state.pending.length) return null;
      // Drains as it renders — non-idempotent, so it can never be replayed.
      return { items: state.pending.map((t) => createMessage(t, 'developer')),
               tokenCount: estimateTokens(state.pending.join('\n')),
               state: { pending: [] } };
    },
  },
};
```

## Pattern: Layer Provides

Expose typed data and functions from a layer. Functions are automatically available as LLM tools. Use `context()` + `InferContext<>` for end-to-end type safety.

```typescript
import { z } from 'zod';
import {
  context, step, loop, spawn, until, any, layerData, layerFunction, Slot,
  type InferContext, type ContextLayer, type ContextScope,
} from '@noetic-tools/core';

interface TaskState {
  tasks: string[];
  completed: number;
}

// Layer factory: use `satisfies` + `as const` on id to preserve literal types
function taskLayer() {
  return {
    id: 'tasks' as const,
    slot: Slot.SCRATCHPAD,
    scope: 'execution' as const satisfies ContextScope,
    hooks: {
      async init() {
        return { state: { tasks: [], completed: 0 } };
      },
    },
    provides: {
      pending: layerData<string[], TaskState>({
        read: (state) => state.tasks,
      }),
      complete: layerFunction<{ task: string }, void, TaskState>({
        description: 'Mark a task as complete.',
        input: z.object({ task: z.string() }),
        output: z.void(),
        execute: async (args, state) => ({
          result: undefined,
          state: {
            tasks: state.tasks.filter((t) => t !== args.task),
            completed: state.completed + 1,
          },
        }),
      }),
    },
  } satisfies ContextLayer<TaskState>;
}

// 1. Create typed context config
const mem = context([taskLayer()]);
type Mem = InferContext<typeof mem>;

// 2. Code step reads data — fully typed via the TContext generic
const checkStep = runCode<Mem>({
  id: 'check-progress',
  execute: async (_input, ctx) => {
    return `${ctx.context.tasks.pending.length} tasks remaining`;
  },
});

// 3. The callModel step gets `tasks/complete` as a tool automatically
const agent = spawn({
  id: 'task-agent',
  child: loop({
    id: 'task-loop',
    steps: [
      callModel({ id: 'work', model: 'anthropic/claude-sonnet-4', tools: [] }),
    ],
    until: any(until.noToolCalls(), until.maxSteps(10)),
  }),
  context: mem,
});
```

## Plan Mode with `plan()`

The `plan()` layer adds Claude Code-style plan mode to any agent. It restricts tools during planning and injects plan context during execution.

### Basic Usage

```typescript
import { any, callModel, loop, plan, spawn, until } from '@noetic-tools/core';

const assistant = callModel({
  id: 'assistant',
  model: 'anthropic/claude-sonnet-4',
  instructions: 'You are a coding assistant.',
  tools: codingTools,
});

const agent = spawn({
  id: 'planning-agent',
  child: loop({
    id: 'agent-loop',
    steps: [assistant],
    until: any(until.noToolCalls(), until.maxSteps(25)),
  }),
  context: [plan()],
});
```

When the model calls `plan/enterPlanMode`, tool calls are restricted to read-only. The model authors a PRD via `plan/updatePrd`, structures the plan as a JSON `WorkflowDocument` via `plan/setPlanTree({ document })`, factors detailed mechanics into named workflows via `plan/setWorkflow({ name, document })` (referenced from the tree with `{ kind: 'subflow', ref: '<name>' }` nodes), then calls `plan/exitPlanMode({ action: 'execute' })`. Exit rejects dangling subflow refs and workflow cycles before any approval callback runs.

### With Custom Allowed Tools

```typescript
plan({
  additionalAllowedTools: ['SearchDocs', 'ListIssues'],
  maxPrdLength: 1e5,
  maxDepth: 3,
  allowedNodeKinds: ['sequence', 'callModel', 'invokeTool', 'subflow'],
})
```

### Executing an Approved Plan

The plan format IS the JSON workflow runtime format, so the host runs it directly:

```typescript
const onExit = async (state) => {
  const approved = await ui.requestApproval(state.prd, state.planTree, state.workflows);
  if (approved) {
    void parseAndRunWorkflow({
      json: state.planTree,
      workflows: new Map(Object.entries(state.workflows)),
      harness, ctx, tools,
    });
  }
  return { approved };
};
```

### CLI Integration

The CLI includes `plan()` by default. Users type `/plan` to enter plan mode. The agent explores with read-only tools, writes a PRD, structures the plan document plus named workflows, then exits to execute.

---

## Pattern: Custom Reminder Triggers

The CLI's `reminderLayer()` emits `<system-reminder>`-wrapped developer messages based on a registry of triggers. You can contribute triggers from a plugin via the `reminderTriggers` hook.

### Registering a trigger from a plugin

```typescript
import type { NoeticPlugin } from '@noetic-tools/cli';
import type { ReminderTrigger } from '@noetic-tools/cli';

const myPlugin: NoeticPlugin = {
  name: 'my-plugin',
  version: '1.0.0',
  reminderTriggers: async () => [
    {
      id: 'long-bash-streak',
      minTurnsBetweenReminders: 6,
      timing: 'recall',
      shouldFire: ({ state }) => {
        const bashCount = state.toolUsageCounts.get('Bash') ?? 0;
        if (bashCount < 20) {
          return null;
        }
        return 'You have called Bash 20+ times this session. Consider whether a dedicated tool would be cleaner.';
      },
    } satisfies ReminderTrigger,
  ],
};
```

### Reading sibling layer state from a trigger

Use `ctx.readLayerState<T>(layerId)` to inspect another layer's state before deciding to fire:

```typescript
{
  id: 'agent-md-reminder',
  minTurnsBetweenReminders: 15,
  timing: 'recall',
  shouldFire: ({ ctx, state }) => {
    if (state.assistantTurnCount < 15) return null;
    const agentMd = ctx.readLayerState<{ sources: ReadonlyArray<unknown> }>('agent-md');
    if (agentMd === undefined || agentMd.sources.length === 0) return null;
    return 'Remember: AGENT.md rules still apply — re-check the loaded instructions before continuing.';
  },
}
```

### Choosing timing

- `'recall'` — the reminder appears in the next turn's assembled context. Best for periodic nags.
- `'immediate'` — the reminder is injected via `onItemAppend` alongside an incoming tool output. Best for error-recovery reminders that need to appear before the next model call.

### Throttling

`minTurnsBetweenReminders` uses the layer's `assistantTurnCount` clock. The trigger won't fire again until that many assistant turns have elapsed since its last firing. Use `Number.POSITIVE_INFINITY` for "fire once per session."

## Capping LLM history with `history()`

Long sessions accumulate every assistant message and tool round-trip in `itemLog`. Without intervention, the entire transcript is replayed on every LLM call, eventually blowing the model's context window. `history` caps the trailing items projected to the LLM **without** mutating storage:

```typescript
import { history, observations, scratchpad } from '@noetic-tools/core';

const layers = [
  scratchpad(),
  observations(),
  history({ maxItems: 40 }), // default
];
```

Properties of the projection:

- **Storage isolation.** `itemLog`, `accumulatedItems`, session JSON, `getAgentResponse`, and any UI reading the log all see the full transcript. Only the value handed to `assembleView` is narrowed.
- **Minimum-exchange guarantee.** The projected window always contains at least one user `message` and one assistant `message`. If a small `maxItems` value would otherwise truncate one role away, the layer expands backward until both are present (the cap may be temporarily exceeded).
- **Pair integrity.** After slicing, `stripUnresolvedToolCalls` runs on the window so no `function_call` is ever sent to the LLM without its matching `function_call_output` (or vice-versa), and no reasoning item without what it led to — the API rejects both. It can also **add** a result: when reasoning led to several things and only one call has no result, the call stays and is answered with `"No result is on record. It may have taken effect."`. So never store what it returns, and measure again if you trimmed to a size first.
- **Mid-round flow uncapped.** Within a single `callModel` invocation's tool loop, that round's own `function_call` / `function_call_output` items keep accumulating in the wire payload. The cap fires at turn boundaries, not mid-call.
- **Opt-in for the CLI.** When `AgentConfig.history.maxItems` is unset, the layer is not installed and history is uncapped. Set the value via `noetic.config.ts` or the `/config` editor's Memory tab to enable capping.

## Run an agent out-of-process

Swap the adapter to run a specific spawn in its own OS child process. The step composition is unchanged; only the dispatch path differs.

```typescript
// The Node-only adapter factories live in `@noetic-tools/platform-node`;
// `@noetic-tools/core` ships only contracts and in-memory adapters.
import { createFileStorage, createLocalSubprocessAdapter } from '@noetic-tools/platform-node';

// One adapter per process, reused across spawns. Persists handle manifests
// through file storage so a host crash can later reattach.
const subprocess = createLocalSubprocessAdapter({
  storage: createFileStorage({
    root: `${process.env.HOME}/.noetic/subprocess`,
  }),
});

// Option A — default for every spawn on this harness:
const harness = new AgentHarness({
  name: 'out-of-process',
  agentGraph: agent,
  params: {},
  environment: { subprocess },
});

// Option B — per-step override (only this spawn goes out-of-process):
const researchStep = spawn({
  id: 'research',
  child: researchAgent,
  subprocess,
});

// Option C — per-call override on detachedSpawn:
const handle = harness.detachedSpawn(agent, input, ctx, {
  subprocess,
  cwdInit: '/tmp/workspace',
});
```

**When to use**: the child needs a clean crash boundary from the parent (its own pid, its own memory pressure, its own LLM client), or will run long enough that a parent restart during its lifetime is plausible.

**What the adapter does**: spawns `bun run <step-bootstrap>` with `NOETIC_REGISTRY_ENTRY` pointing at the parent's entry module, passes the serialised input via stdin, and captures `handle.metadata.result` / `handle.metadata.error` from stdout. The child re-imports the same step registry and looks up the step by id — which is why step builders auto-register at construction.

## Survive a host crash

When the host that launched a long-running child can crash, configure durable storage so the child survives independently and the parent context can be rebuilt on restart.

For batch items, use stable item ids and durable dispatch paths. With a
`workflow()` or `hydrateWorkflow` root and shared storage with `swap`, call
`harness.wake()` after the prior holder's lease expires. The replacement
reuses the stored workflow revision and replays completed item outputs.
With a kept ACP agent, it also collects the same prompt. Preserve task ids
and use provider-backed `once` keys for writes that may need recovery.
Surface unknown outcomes for review before another attempt.

```typescript
import { AgentHarness } from '@noetic-tools/core';
import { createFileStorage, createLocalSubprocessAdapter } from '@noetic-tools/platform-node';

// Three roots: subprocess manifests, checkpoint snapshots, per-project task state.
const subprocessStorage = createFileStorage({
  root: `${process.env.HOME}/.noetic/subprocess`,
});
const checkpointStorage = createFileStorage({
  root: `${process.env.HOME}/.noetic/checkpoints`,
});

const harness = new AgentHarness({
  name: 'crash-proof',
  agentGraph: agent,
  params: {},
  environment: {
    subprocess: createLocalSubprocessAdapter({ storage: subprocessStorage }),
    // The checkpoint store defaults to one over this adapter.
    storage: { adapter: checkpointStorage },
  },
});

// Anything the harness spawns + every turn's state is durably recorded.
const handle = harness.detachedSpawn(backgroundWorkerStep, input, parentCtx);

// ... process crashes ...

// On second boot, construct the same harness against the same roots, then
// rediscover the live children and rebuild a context per execution:
for (const live of await harness.subprocess.listLive()) {
  const executionId = live.metadata?.executionId;
  if (executionId === undefined) {
    continue;
  }
  const restoredCtx = await harness.restore(executionId);
  if (restoredCtx === null) {
    continue; // no checkpoint snapshot for this execution
  }
  // restoredCtx has the pre-crash item log, layer state, and cwd.
  // Re-subscribe to the handle's IPC stream, replay pending ask-user
  // modals, keep going.
}
```

**Key points**:

- Recovery is two primitives: `harness.subprocess.listLive()` rediscovers children from the persisted manifest, and `harness.restore(executionId)` rebuilds each context from its checkpoint or, failing that, its step ledger (returning `null` when neither exists). A rehydrated handle's `metadata` carries `executionId` (the child), `parentExecutionId` (the context that spawned it — the one to restore to rejoin the parent), and the caller's `metadata` tags from the original request. The Noetic CLI ships a `reattachLiveChildren` convenience wrapper over exactly this loop, but it lives in a separate repository — any host can call the two primitives directly.
- Subprocess manifests and checkpoint snapshots live at distinct roots (`~/.noetic/subprocess` vs `~/.noetic/checkpoints`). Override both via `NOETIC_HOME=/some/dir` if needed.
- `checkpoint()` is a no-op without storage — with `environment.storage.adapter` set, the checkpoint store defaults to one over it (the harness option `durability: false` turns it off); `listLive()` returns the empty set when the subprocess adapter has no storage. Durability follows storage and degrades gracefully.
- A restored context stands where the interrupted run began. Resume by running the same step on the same input: finished steps (and finished model-loop rounds) replay with their history, and the run continues live. `execute()` sessions resume a cut-off turn when its messages are re-delivered with the same `messageId`s. Different messages abandon it; one of its messages delivered again after that runs as a new turn.
- The default in-memory adapter also accepts a `storage` option for tests that want manifest round-trip behaviour without launching real OS children.

## Pattern: Tasks That Need Each Other

Run a set of tasks where some need others' results, each as early as it can, and keep one failure from stopping unrelated work:

```typescript
import { inParallel, runCode, type ContextData, type DependentPathInput } from '@noetic-tools/core';

const task = (id: string) =>
  runCode<ContextData, string, string>({ id, execute: async (request) => run(id, request) });

const tasks = inParallel<ContextData, string, string>({
  id: 'tasks',
  mode: 'settle',
  concurrency: 4,
  paths: [
    task('a'),
    task('c'),
    task('e'),
    {
      id: 'd', // the path's own id: it stays when the step is renamed or gets others beside it
      step: runCode<ContextData, DependentPathInput<string, string>, string>({
        id: 'run-d',
        execute: async ({ input, outputs }) => run('d', `${input}\n${outputs.c}`),
      }),
      dependsOn: ['c'],
    },
  ],
  merge: (results) => JSON.stringify(results.map(({ stepId, status, failedDependency }) => ({ stepId, status, failedDependency }))),
});
```

**Key points**:

- `d` starts when `c` completes, even while `e` is running. A `sequence` of `inParallel` layers would hold it until the whole layer ends.
- If `a` fails, `d` still runs. If `c` fails, `d` is `skipped` with `failedDependency: 'c'`.
- Use mode `all` for fail-fast.
- To let people repair a failure, add `onFailure: 'hold'`. `c` failing then holds `c` and blocks `d`, and the turn parks until a decision arrives, from any process:

```typescript
const paths = (await harness.getStoredThread(threadId))?.paths ?? []; // d: { status: 'blocked', blockedBy: 'c' }
for (const { name, reason, callId, questionId } of await harness.pending({ threadId })) {
  if (reason !== 'path') {
    continue; // a tool call that waits for approval, not a failed path
  }
  const answer = name === 'c' ? { output: 'fixed' } : { action: 'allow' as const }; // complete it by hand, or run it again
  await harness.execute({ type: 'noetic:decision', callId, questionId, ...answer }, { threadId });
}
```

  Or, while `c` still waits, say that `d` shall never start. A blocked path is not in `pending()`, so name it by its id. Once `c` is completed, `d` runs, and a denial is refused:

```typescript
await harness.execute({ type: 'noetic:decision', callId: 'd', action: 'deny' }, { threadId });
```

  Give such a graph its own thread: a `next-turn` message waits until it ends.
- To add tasks while it runs, write the graph in JSON with `"open": true` and send `{ type: 'noetic:paths', parallel, key, add }` through `execute()`. `drop` finished paths now and then, and `close` it to end it.
- In JSON, put `"dependsOn": ["c"]` on the path's node and use `"merge": "results"`.

## Pattern: Concurrent Workers with Content-Keyed Replay

Replay identity is positional by default: a resumed step gets the output recorded at the same execution path. With work-stealing workers, which batch a worker picks is timing-dependent, so positional replay can hand one batch's answer to another, and orchestration steps that only mutate state get skipped. Replay the expensive leaves by content and let the cheap orchestration re-run:

```typescript
import { inParallel, runCode, type ContextData } from '@noetic-tools/core';

const queue: string[] = loadBatches();

// Paid leaf call: keyed by content, replays whichever worker runs it.
const gradeBatch = runCode<ContextData, string, string>({
  id: 'grade-batch',
  replayKey: (batch) => `grade:${batch}`,
  execute: async (batch) => grade(batch),
});

// Orchestration: timing-dependent and cheap, so never recorded.
const worker = (id: string) =>
  runCode<ContextData, string, string[]>({
    id,
    durable: false,
    execute: async (_input, ctx) => {
      const out: string[] = [];
      for (let batch = queue.shift(); batch; batch = queue.shift()) {
        out.push(String(await ctx.harness.run(gradeBatch, batch, ctx)));
      }
      return out;
    },
  });

const pool = inParallel<ContextData, string, string[]>({
  id: 'worker-pool',
  mode: 'all',
  durable: false, // a recorded pool would replay wholesale and skip the workers
  paths: () => [worker('worker-a'), worker('worker-b')],
  merge: (results) => results.flat(),
});
```

**Key points**:

- Mark every orchestration level `durable: false`, including the parent `inParallel`: a recorded parent replays its whole output without descending.
- `durable: false` does not propagate — the keyed leaf under a non-durable worker still replays.
- A `replayKey` must encode everything that makes the call distinct (method, exact request, sample index); equal keys share one recorded output across the execution.
- In a JSON workflow, write the leaf as a node with `"replayKey": true` (or `{ "from": [...] }`) and give it the same `id` in every worker path; mark the pool and workers `"durable": false`.
- Concurrent `harness.run` calls on one context are safe: each step runs on its own lane, so paths never interleave. Different step ids get distinct paths; the same id run concurrently is numbered in dispatch order (`/worker#0`, `/worker#1`), which only survives a resume when that order is fixed — otherwise key the step with `replayKey`.

## Durable IPC server (tasks-system pattern)

Long-lived task runners (planner, implementer, agent-ci) expose their harness over a unix socket so the TUI can chat with them live. The IPC server composes a `DurableOutboundQueue` so chat survives a parent-process crash without losing or duplicating frames.

```typescript
import {
  AgentIpcServer,
  createDurableOutboundQueue,
  createFileStorage,
} from '@noetic-tools/platform-node';

const storage = createFileStorage({
  root: `${process.env.HOME}/.noetic/subprocess`,
});

// The server composes the queue automatically when you hand it a storage.
// Outbound frames are wrapped in `{type: 'durable', seq, frame}` envelopes.
// On client reconnect, the server handles `durableResume { ackedThrough }` by
// replaying queue.frameRange(ackedThrough + 1). On `durableAck { throughSeq }`
// it calls queue.ackUpTo(throughSeq) to compact.
const server = new AgentIpcServer({
  socketPath,
  chatHistoryStore,
  taskLogger,
  askUserService,
  storage,  // <-- opt in to durable outbound
});

await server.start();
```

**When to compose `DurableOutboundQueue` manually** (without `AgentIpcServer`): any framed byte stream — WebSocket, TCP, plain JSONL file — can use the same pattern.

```typescript
import { createDurableOutboundQueue } from '@noetic-tools/platform-node';

const queue = await createDurableOutboundQueue({ storage, socketPath });

// Producer (server):
const encoded = JSON.stringify(originalFrame);
const { seq } = await queue.append(encoded);
socket.write(encodeFrame({ type: 'durable', seq, frame: originalFrame }));

// On client durableAck { throughSeq }:
await queue.ackUpTo(ack.throughSeq);

// On client durableResume { ackedThrough } (after server hello):
for (const entry of await queue.frameRange(resume.ackedThrough + 1)) {
  socket.write(encodeFrame({
    type: 'durable',
    seq: entry.seq,
    frame: JSON.parse(entry.frame),
  }));
}
```

`PROTOCOL_VERSION = 2` in `packages/platform-node/src/agent-ipc-protocol.ts`. The v2 frames (`durable`, `durableResume`, `durableAck`) are backwards compatible — peers that don't opt in neither emit nor receive them.

## Subprocess-spawned task agent (planner / implementer)

A task runner (planner, implementer, reviewer…) is a thin composition of the generic "run an agent out-of-process" + "survive a host crash" patterns above: one `harness.detachedSpawn` call against a shared, durably-stored `SubprocessAdapter`, with the adapter's own manifest as the source of truth for "what is still running".

```typescript
// One shared adapter per host, backed by file storage so the manifest
// survives a restart.
const subprocess = createLocalSubprocessAdapter({
  storage: createFileStorage({ root: `${process.env.HOME}/.noetic/subprocess` }),
});

// Launcher: refuse to start if a live runner already exists for this task.
// The adapter's manifest is queried directly — no sidecar files.
const live = await subprocess.listLive();
const existing = live.find((h) => h.metadata?.executionId === plannerExecutionId);
if (existing !== undefined) {
  throw new Error(`planner already attached: ${existing.id}`);
}

const handle = harness.detachedSpawn(plannerStep, input, ctx, {
  subprocess,
  cwdInit: taskDir,
});
```

Key points:

- Derive the runner's `executionId` deterministically from the task identity (e.g. `` `${taskId}:planner` ``) so `listLive()` alone answers "is this runner already attached?". `SubprocessHandleMetadata` carries `executionId`, `result`, and `error`; the same id is what `harness.restore(executionId)` rebuilds a context from.
- Delete-guards, pause/cancel, kanban lookups, and live-chat routing can all go through that one query — no `_planner.json` / `_implementer.json` sidecars to maintain.
- The runner bootstrap (the child runtime spawned by `createLocalSubprocessAdapter`) constructs its own `AgentHarness` with task-scoped tools and drives a ReAct-style loop or interview step. The adapter clears its manifest entry on exit automatically.
- Durability is inherited from the shared adapter's file storage at `~/.noetic/subprocess/` — no hand-rolled `pidStarttime` sidecars.
- The Noetic CLI's tasks system is the reference consumer of this pattern (worktree provisioning, pid-identity checks, LLM interview responders), but it is developed in a separate repository and is not importable from this workspace.

## Pattern: Static Mode-Routing Workflow

When a workflow has several distinct modes (e.g. plan → act → verify → fix → done) and the transition between modes is deterministic, express it as a single static step tree that routes on **context-layer state**, not on LLM output. This keeps the graph walkable by `collectAllTools` and the eval optimizer, while retaining per-mode sub-agents with different tool sets and instructions.

Three building blocks do the work:

1. **A flow-state context layer** carrying a `mode` field plus whatever bookkeeping the transitions need (attempt counts, findings, approval questions).
2. **Sub-agents as module-level `Step` consts** — each mode is a `spawn()` around a `loop()` that reads `mode`-specific tools / instructions via lazy `(ctx) => ...` getters.
3. **A `conditional()` router** that reads `readFlowState(ctx).mode` and returns the matching sub-agent. Pair the outer `loop()` with `until.outputEquals(SENTINEL)` and a trailing `doneStep` that emits the sentinel to exit cleanly.

```typescript
// 1. Flow-state context layer (schema omitted for brevity)
export const flowLayer: ContextLayer<FlowState> = { /* ... */ };

export function readFlowState(ctx: Context<ContextData>): FlowState {
  const raw = ctx.context[FLOW_LAYER_ID]?.state;
  return FlowStateSchema.safeParse(raw).data ?? {};
}

// 2. Per-mode sub-agents — lazy instructions + filtered tools
const planAgent: Step<ContextData, string, string> = spawn({
  id: 'plan-agent',
  child: loop({
    id: 'plan-loop',
    steps: [
      callModel({
        id: 'plan-chat',
        model: (ctx) => readParam(ctx, 'model', '', isString),
        instructions: (ctx) => PLAN_INSTRUCTIONS,
        tools: (ctx) =>
          (ctx.unifiedTools ?? []).filter((t) => PLAN_MODE_TOOL_NAMES.has(t.name)),
      }),
      postPlanCheckStep, // inspects output, flips flow-state mode
    ],
    until: until.noToolCalls(),
  }),
});

// 3. Router + sentinel-driven exit
const DONE_SENTINEL = '<<<workflow-done>>>';
const doneStep: Step<ContextData, string, string> = runCode({
  id: 'done',
  async execute() { return DONE_SENTINEL; },
});

const workflow = loop({
  id: 'mode-loop',
  steps: [
    conditional({
      id: 'mode-dispatch',
      route: (_input, ctx) => {
        const mode = readFlowState(ctx).mode ?? 'plan';
        return { plan: planAgent, act: actAgent, done: doneStep }[mode];
      },
      // Exposes all routes to collectAllTools so their unified tool pool
      // includes every sub-agent's tools, even the ones not currently reached.
      _optimizable: frameworkCast<Step<ContextData>[]>([planAgent, actAgent, doneStep]),
    }),
  ],
  until: until.outputEquals(DONE_SENTINEL),
});
```

Key points:

- Tools needed across modes must be supplied via `AgentHarness.tools` (since each step's `tools` is a `(ctx) => ...` getter, `collectAllTools` skips them). The per-step getter then filters `ctx.unifiedTools` down to that mode's allow-list.
- `until.outputEquals` (not `outputContains`) is the right predicate for sentinels — exact equality avoids substring collisions when sub-agent output happens to quote the marker.
- Each step that mutates flow state must call both `ctx.harness.setLayerState` (via `writeFlowState`) AND flush via `ctx.harness.storeLayers` so the next turn's rehydrate sees the post-mutation value instead of the stale pre-LLM snapshot.
- The `_optimizable` list on `conditional()` tells `collectAllTools` which routes exist — without it, tools in not-currently-routed sub-agents are invisible to the unified pool and their tool calls will be rejected as unknown.

Driving the workflow headlessly (no interactive turn loop): create a context, force the starting mode by writing the flow layer's state, and run the workflow directly with the task as input. Pair the pattern-local `readFlowState` above with `writeFlowState` (sets layer state) and `persistFlowState` (flushes via `harness.storeLayers`). Passing the task as the `run` input is what delivers it to the spawned sub-agent; `run` populates `ctx.unifiedTools` (and spawned sub-agents inherit it) so the mode loop has the harness tools, and sub-agent usage rolls up onto `ctx`.

```typescript
const ctx = harness.createContext();
writeFlowState(ctx, { mode: 'act' }); // skip the plan-approval gate
await persistFlowState(ctx);
const result = await harness.run(workflow, task, ctx);
// ctx.tokens / ctx.cost include the spawned per-mode sub-agents
```

When no `AskUserQuestion` tool is registered, give the plan path its own auto-approval step so it can't stall waiting on a user; forcing `act` skips planning entirely. The Noetic CLI's code agent is the reference consumer of this pattern (plan / act / verify / fix modes over a shared flow-state layer), but it is developed in a separate repository and is not importable from this workspace.

## Pattern: Dynamic Workflow (LLM-Generated JSON)

An LLM generates a complete workflow as JSON, which the harness hydrates and executes in the same session.

```typescript
import { dynamicWorkflow, AgentHarness } from '@noetic-tools/core';

const agent = dynamicWorkflow({
  model: 'openai/gpt-4o',
  tools: [searchTool, calcTool],
  instructions: 'Create an efficient multi-step workflow',
  maxDepth: 5,
  maxRevisions: 3,
});

const harness = new AgentHarness({
  name: 'dynamic-planner',
  agentGraph: agent,
  params: {},
});

await harness.execute('Research quantum computing and summarize');
const response = await harness.getAgentResponse();
```

Key points:

- The planner LLM receives instructions describing the JSON workflow schema and available tools, then generates a `WorkflowDocument` as structured output.
- The document is validated against `WorkflowDocumentSchema`, hydrated into a native `Step` tree via `hydrateWorkflow`, then executed with the same interpreter as hand-written compositions.
- `maxRevisions` controls retry attempts when the LLM produces invalid JSON. Each retry includes the previous validation error as feedback.
- `maxDepth` caps workflow tree depth to prevent runaway nesting.
- Inline closures don't serialise — a `runCode` node carries its body as a code string dispatched through a subprocess adapter. Its optional `subprocess` names the adapter: `HydrationContext.resolveSubprocess(name)` first, else the harness's subprocess adapter of that name (`environment.subprocess: { sandbox: { adapter }, … }`) — which a document run by `parseAndRunWorkflow` / `dynamicWorkflow` may name only when the host's `runCode: { subprocess: ['sandbox'] }` grant lists it. On Node, `createLocalSubprocessAdapter()` (from `@noetic-tools/platform-node`, passed as `environment.subprocess`) runs it: the input goes in on stdin, stdout comes back as the output, and a failure's error carries the end of stderr. JSON workflows compose from `callModel`, `invokeTool`, `runCode`, and structural node kinds (`sequence`, `inParallel`, `loop`, `conditional`, `spawn`, `withContext`, `schedule`, `subflow`).
- **Functions in JSON: `fromParams`.** Wherever a TypeScript step takes a function, the node names a harness param that holds it: `{ "kind": "callModel", "id": "ask", "fromParams": { "model": "pickModel" } }` with `new AgentHarness({ params: { pickModel: (ctx) => … } })`. The param is looked up and the function called on every read, never cached; a non-function param is the option's value. Options: every node `replayKey`, `emitItems` (a function of the output), `onStart` / `onDone` (hooks of its `emitItems` config; may be generators); `callModel` `model` / `instructions` / `tools` / `emit`; `runCode` `execute` (in process, no subprocess adapter); `invokeTool` and `call` `args`; `call` and `wait` `connection`; `wait` `filter`; `verify` `subject`; `decide` `model` / `instructions` / `context` / `emit`; `routeSwitch` `on` (needs `default`); `conditional` `route` (gives a target's `id`; routes carry no test); `inParallel` `merge`; `loop` `prepareNext` / `onError`, plus the until predicate `{ "kind": "param", "name" }`; `acp-agent` `prompt` / `content` / `instructions` / `cwd` / `mode` / `model` / `tools` / `onPermissionRequest` / `emit`. An unknown param fails the run or turn at its start (`UNKNOWN_PARAM_REFERENCE`). Options that are synchronous in TypeScript (`replayKey`, loop `prepareNext` / `onError`, `routeSwitch` `on`, an `emit` filter) fail with `PARAM_MUST_BE_SYNC` if the function gives a promise. A function gets its node's input as JSON text when it follows another node in a `sequence`. An until function returns a verdict `{ stop: boolean }`; a `route` function returns a target's `id` as the document wrote it. `parseAndRunWorkflow` / `dynamicWorkflow` let a document read only params named in `params: [...]` (`PARAM_NOT_ALLOWED` otherwise), and never, granted or not, the options its grants cannot check: `tools` on `callModel`; `tools` / `cwd` / `mode` / `model` / `onPermissionRequest` on `acp-agent`; `connection` on `call` / `wait`; `subject` on `verify`.
- More JSON node options that mirror the builders: `callModel` / `decide` `projection` and `emit`; `loop` `onError`, `maxHistorySize`, `inbox: { name }`, `parkTimeout`; `schedule` `jitter`, `inbox`; `spawn` `subprocess`; `acp-agent` `content`, `output`, `clientCapabilities.additionalDirectories` / `allowAnyPath`, and permission rules with `titlePattern` / `titleFlags` for a `RegExp` title. Documents run by `parseAndRunWorkflow` / `dynamicWorkflow` cannot turn `emit` off.
- To run host code in process, name a function in `fromParams.execute` on a `runCode` node, or register a tool and call it with an `invokeTool` node. It runs as the TypeScript `invokeTool` step does (input schema check, steering, `needsApproval`), and its output is the tool's result. Its `args` are JSON with `{ "$expr": "<JSONata>" }` wherever a value is computed from the node's input or `$steps`, e.g. `"args": { "title": { "$expr": "$steps.triage.title" } }`. A tool that throws fails the flow: the innermost `step_failed` names the node and its `cause` is the tool's error.
- A JSON `callModel` node with no `model` runs on the harness `model` (else `openai/gpt-4o`). `"output": { "schema": <JSON Schema> }` gives it structured output: the answer is parsed and checked like a TypeScript `output` schema, and later nodes read its fields from `$steps.<id>`.
- `$runs.<loop id>` is how many times a loop's body has run: `"expr": "ok = false and $runs.tries = 3"` after a loop tells "ran out of tries" from "succeeded". To key a fork's results by path, follow the `inParallel` with `{ "kind": "compute", "expr": "{ \"a\": $steps.a, \"b\": $steps.b }" }`.
- Tools are referenced by name in JSON and resolved from the `HydrationContext.tools` registry at hydration time.
- A published JSON Schema (draft 2020-12) is generated from `WorkflowDocumentSchema` and shipped at the `@noetic-tools/core/schema` export subpath (`$id`: `https://noetic.tools/schema/noetic-workflow.schema.json`). Reference it via a `$schema` key in hand-written or LLM-generated documents for editor autocompletion and validation. **The `*.schema.json` files are generated — never hand-edit them. Whenever you change `WorkflowDocumentSchema` (or any node/predicate variant) in `packages/core/src/schemas/workflow.ts`, you MUST run `bun run gen:schema` in the same commit** to regenerate both the package artifact and the hosted web copy (`packages/web/public/schema/...`); a drift-gate test fails CI otherwise. See `.claude/rules/sync-spec-code-docs.md` Requirement 6.

A complete runnable example — an Opus planner generating a "mixture-of-agents" workflow (four models in parallel → an Opus judge that synthesises the answer) and executing it — lives at `packages/core/examples/dynamic-judge-workflow.ts`, with the canonical document committed at `packages/core/examples/multi-model-judge.workflow.json`.

To show progress before a workflow ends, put `emitItems` on a node: it emits as soon as the node finishes, on every iteration inside a loop. For a structured progress item, declare a custom item at the document root and emit it with hooks; it streams an event per `onStart` and a final item per `onDone`, and types the harness's results when the TypeScript side passes the matching `customItem()` to `workflow({ customItems })`:

```json
{
  "version": 1,
  "customItems": {
    "progress": {
      "type": "myapp:progress",
      "event": { "type": "object", "properties": { "left": { "type": "number" } }, "required": ["left"] },
      "output": { "type": "object", "properties": { "left": { "type": "number" } }, "required": ["left"] }
    }
  },
  "root": {
    "kind": "loop", "id": "drain", "maxIterations": "infinity",
    "body": { "kind": "compute", "id": "step", "expr": "{ 'n': n - 1 }",
              "emitItems": { "item": "progress", "onStart": "{ 'left': n }", "onDone": "{ 'left': n }" } },
    "until": { "kind": "expr", "expr": "n = 0" }
  }
}
```

Set `emitItemsOnReplay: true` on the harness to stream emitted items again when a crashed run resumes.

For running pre-built JSON workflows without an LLM planner step:

```typescript
import { parseAndRunWorkflow } from '@noetic-tools/core';

const result = await parseAndRunWorkflow({
  json: workflowJsonFromDatabase,
  harness,
  ctx: harness.createContext(),
  tools: [searchTool, calcTool],
});
```

## Pattern: Plan with an LLM, Execute with a Coding Agent

`step.acpAgent` runs a real coding agent as a step, over the Agent Client Protocol. Compose it after a planning `callModel` step: the model decides *what* to do, the coding agent does it against the workspace.

```typescript
import { AgentHarness, callModel, runCode, step } from '@noetic-tools/core';
import { claudeCode } from '@noetic-tools/acp';
import { createLocalSubprocessAdapter } from '@noetic-tools/platform-node';

const plan = callModel({
  id: 'plan',
  model: 'anthropic/claude-sonnet-4-20250514',
  instructions: 'Turn the request into a concrete, ordered implementation plan.',
});

const pipeline = runCode({
  id: 'plan-then-build',
  execute: async (input: string, ctx) => {
    const planned = await ctx.harness.run(plan, input, ctx);
    // The plan flows in as the coding agent's prompt for this turn.
    const execute = step.acpAgent({
      id: 'execute',
      agent: claudeCode(),
      prompt: `Implement this plan in the current repo:\n\n${planned}`,
      permissions: { allow: [{ kind: 'read' }, { kind: 'edit' }] },
    });
    return ctx.harness.run(execute, planned, ctx);
  },
});

// The coding agent is a process: the harness says where processes run.
const harness = new AgentHarness({
  name: 'builder',
  agentGraph: pipeline,
  params: {},
  environment: { subprocess: createLocalSubprocessAdapter() },
});
await harness.execute('Add input validation to the signup endpoint.');
```

Key points:

- The agent's file reads/writes and shell commands are served by `ctx.fs` and `ctx.shell`, so its workspace access is sandboxed and audited like a first-party step. Its output streams as the same text, reasoning and `tool_call_*` events a `callModel` step emits, its file and shell calls as `workspace_access`, and it charges `ctx.tokens`/`ctx.cost` like any `callModel` step.
- `permissions` governs what the agent may do. The default is **deny**: a step that grants nothing lets the agent do nothing but talk. Grant by ACP tool `kind` (`read`, `edit`, `execute`, …) or `title`.
- Add `output: SomeSchema` to parse the agent's final text into a typed object, exactly like `callModel`.
- A fresh session is seeded with the conversation so far, so the agent understands what earlier steps established.

## Pattern: Reuse a Coding-Agent Session Across Steps

By default each ACP step opens a connection and closes it on completion. Give two steps the same `session.reuse` key to keep one live connection + session across them — the second turn sees the first turn's history on the agent side.

```typescript
const investigate = step.acpAgent({
  id: 'investigate',
  agent: claudeCode(),
  prompt: 'Find the root cause of the failing auth test. Do not change code yet.',
  permissions: { allow: [{ kind: 'read' }] },       // read-only investigation
  session: { reuse: 'bugfix', keepAlive: 'run' },   // shared for the rest of this run
});

const fix = step.acpAgent({
  id: 'fix',
  agent: claudeCode(),
  // Same `reuse` key → same session, so the agent already has its findings in context.
  prompt: 'Now apply the minimal fix for the root cause you found.',
  permissions: { allow: [{ kind: 'read' }, { kind: 'edit' }] },
  session: { reuse: 'bugfix', keepAlive: 'run' },
});
```

- `reuse` keys a connection + session stored on the `AgentHarness`; the same key resolves to the same live session across steps.
- `keepAlive` defaults to `'step'`. Use `'run'` and a shared `reuse` key for turns in one root run, not two `harness.execute()` calls. Without adapter activity, `'harness'` keeps the agent across runs until `await harness.close()`. A `reuse` key without a `keepAlive` scope throws `ACP_REUSE_WITHOUT_KEEPALIVE`.
- For tracked work set `const activity = createLiveHandles()` and configure `environment: { subprocess: createLocalSubprocessAdapter({ activity }) }` on the harness. Subscribe with `activity.subscribe(listener)` before running. The step only selects an adapter by name. Even `'harness'` is capped at the run; tracked agents cannot reattach. Use `adapter.subscribe?.(listener)` separately for native spawns.
- Each step gets its own `permissions`: the host is rebound per turn, so `fix`'s broader policy really does apply even though `investigate` opened the connection.
- The agent and `clientCapabilities` are fixed per connection; a step joining the session with different ones throws `ACP_SESSION_AGENT_CONFLICT` / `ACP_SESSION_CAPABILITY_CONFLICT`.
- `session.load` resumes an ACP session id from an earlier run, for agents that advertise `loadSession`.

## Pattern: Coding Agent as a JSON Workflow Node

`acp-agent` is a JSON node kind, so a plan-then-build sequence can be expressed entirely as data. The node names the agent by a registry key; the adapter instance is injected at hydration time via `HydrationContext.acpAgents`, since adapters aren't JSON-serialisable.

```json
{
  "version": 1,
  "root": {
    "kind": "sequence",
    "id": "plan-then-build",
    "steps": [
      {
        "kind": "callModel",
        "id": "plan",
        "model": "anthropic/claude-sonnet-4-20250514",
        "instructions": "Turn the request into a concrete, ordered implementation plan."
      },
      {
        "kind": "acp-agent",
        "id": "execute",
        "agent": "claude-code",
        "prompt": "Implement the plan above in the current repo.",
        "permissions": { "default": "deny", "allow": [{ "kind": "read" }, { "kind": "edit" }] },
        "session": { "reuse": "build", "keepAlive": "run" }
      }
    ]
  }
}
```

Hydrate it with a registry built from the agent presets:

```typescript
import { hydrateWorkflow, AgentHarness, type HydrationContext } from '@noetic-tools/core';
import { claudeCode, codex, createAcpAgentRegistry } from '@noetic-tools/acp';
import { createLocalSubprocessAdapter } from '@noetic-tools/platform-node';

const harness = new AgentHarness({
  name: 'json-builder',
  params: {},
  environment: { subprocess: createLocalSubprocessAdapter() },
});
const ctx = harness.createContext();

const hydrationCtx: HydrationContext = {
  tools: new Map(),
  executeStep: harness.run.bind(harness),
  acpAgents: createAcpAgentRegistry(claudeCode(), codex()),
};

const root = hydrateWorkflow(workflowJson, hydrationCtx);
const result = await harness.run(root, 'Add input validation to the signup endpoint.', ctx);
```

Key points:

- An `acp-agent` node carries `agent` and optional `prompt` (left out, the node's input is the prompt) / `cwd` / `mode` / `model` / `tools` / `permissions` / `clientCapabilities` / `session` / `emit` — the JSON mirror of the `step.acpAgent` options. `tools` are served to the agent through noetic's tool bridge, as in TypeScript; a stdio `{ "mcp" }` entry starts where the agent runs.
- `createAcpAgentRegistry(claudeCode(), codex(), …)` builds the `Map<string, AcpAgent>` the hydrator resolves nodes against. The keys are the adapters' `agentId`s, an **open** set — supporting a new agent needs another entry, not a schema change. An unregistered `agent` fails hydration with `UNKNOWN_ACP_AGENT_REFERENCE`.
- `parseAndRunWorkflow` and `dynamicWorkflow` take the same registry as `acpAgents`. For a document you did not write, they cap each agent's `permissions`, `cwd`, `clientCapabilities` and `session` by the `acp` allowlist (`acp: { 'claude-code': { clientCapabilities: { readTextFile: true, writeTextFile: true }, cwd: '/srv/checkouts' } }`; narrowest defaults without an entry), give the document's sessions their own namespace, and check every MCP server it names — `{ "mcp": … }` entries in `tools` or the document's `connections` — against the `mcp` allowlist before anything runs: HTTP/SSE by URL pattern (`urls: [{ url: 'https://mcp.example.com/*', secrets: { 'mcp.token': 'Authorization' }, policy: { deny: ['delete_*'] } }]`), stdio by exact command and args (`commands: [{ command: 'npx', args: ['-y', '@acme/docs-mcp'] }]`), header or env values only as `{ "$secret": "<name>" }` bound by the grant, and the grant's `policy` — never the document's. `provider: mcp` connects a granted server (it arrives in ACP's shape, secrets resolved). No `mcp` refuses every server (`CONNECTION_NOT_ALLOWED`), and no `connections` grants no harness connection, just as `connections: {}`.
- A JSON `callModel` / `acp-agent` node gives the model a connection's tools with `{ "connection": "linear", "ops": ["get_*"] }` (a harness or turn connection, narrowed to what `connections` grants) or an inline `{ "mcp": { "name": "linear", "type": "http", "url": "…", "headers": [{ "name": "Authorization", "value": { "$secret": "linear.token" } }] } }` server — the same tool names and results as `connectionTools('linear', …)` / `tools: [mcp(…)]`. The same `{ "mcp" }` entry under the document's `connections` (keyed by its name) attaches it for the whole document. A document run from a step mid-turn attaches its entries when it starts; they are released with the turn.

## Pattern: Generative UI Interaction Loop

An agent renders a UI, the user interacts, and the loop continues until they submit. The `openUiSurface()` layer owns the state on the server; a loop predicate reads it. Requires `@noetic-tools/openui` (depends only on `@noetic-tools/context` + `@noetic-tools/types`; core never imports it).

```typescript
import { AgentHarness, callModel, context, type ContextData, loop } from '@noetic-tools/core';
import { createLibrary, defineComponent, openUi, openUiSurface, ui } from '@noetic-tools/openui';
import { z } from 'zod';

const library = createLibrary([
  defineComponent({ name: 'Form', props: z.object({ id: z.string(), children: z.array(z.unknown()) }) }),
  defineComponent({ name: 'Field', props: z.object({ label: z.string(), bind: z.string() }) }),
  defineComponent({ name: 'Submit', props: z.object({ label: z.string() }) }),
]);

const surface = openUiSurface({ library });

const checkout = loop({
  id: 'checkout',
  steps: [
    callModel<ContextData, string, unknown>({
      id: 'render',
      model: 'claude-sonnet-5',
      tools: [validateAddress], // Query/Mutation bindings resolve against these tools
      output: openUi(library),
    }),
  ],
  until: ui.submitted(surface, 'checkout-form'),
});

const harness = new AgentHarness({
  name: 'checkout-agent',
  agentGraph: checkout,
  params: {},
  contextLayers: [surface],
});
```

Key points:

- **The model emits a UI, not text.** `output: openUi(library)` folds the generated component prompt into the step and returns a `UiDocument`. Each statement streams as an `openui.node`/`openui.state`/`openui.query` framework event.
- **State lives on the server.** `openUiSurface()` reduces client interactions into `vars`/`interactions`, renders a budget-trimmed `<ui_surface>` block into the model's view each turn, and persists (thread scope) so a resumed run or reconnecting client reconstructs the exact UI.
- **The loop waits for a submit.** `ui.submitted(surface, ref)` reads the live surface via the layer instance — no new primitive. Also `ui.interacted(surface, kind?)` and `ui.toAssistant(surface)`.
- **Serve it** with `serveOpenUi(harness, { surface })` from `@noetic-tools/openui/server`, pointed at OpenUI's React client. Tool-authored UI (`ui: { call, progress, result }` on a tool, built with `fragment(library)`) works alongside — or without — the codec.

## Pattern: Multi-Platform Chat Bot (chat-sdk.dev)

Run a harness as the brain of a Slack/Teams/Discord/Telegram bot with `@noetic-tools/chat-sdk`. One handler wires seeding, execution, and streaming; chat tools with approval gates ride external channels.

```typescript
import { Chat } from 'chat';
import { AgentHarness } from '@noetic-tools/core';
import {
  noeticAgent, chatTools, createChatHistoryStore,
  approvalRequests, resolveApproval,
} from '@noetic-tools/chat-sdk';

const chat = new Chat({ adapters: [slack()], state: redis() });

const harness = new AgentHarness({
  name: 'support-bot',
  agentGraph: agentLoop,
  params: {},
  tools: await chatTools({ chat }), // write tools keep the vendor's approval gate
});

chat.onSubscribedMessage(noeticAgent({
  harness,
  historyLimit: 20,
  history: createChatHistoryStore({ get: (k) => redis.get(k), set: (k, v) => redis.set(k, v) }),
  deliveryMode: 'between-rounds',
}));
```

- **Streaming is turn-scoped.** Each incoming message becomes one harness turn; the translated stream terminates at `turn_completed`, which is what resolves `thread.post()`. Tool calls render as `task_update` cards on Slack/Linear and degrade elsewhere.
- **History survives restarts** with a store: threads seed from persisted items instead of refetching the platform, and completed model items pump from `getItemStream` into the store.
- **Approvals flow through external channels.** A gated tool parks; ONE integration observer per harness watches `harness.getChannelStream(approvalRequests, APPROVAL_SCOPE)` (a never-closed lifetime scope — no execution id needed), routes the card by `request.threadId`, and the click calls `resolveApproval({harness, decision})`. Rejections surface to the model as tool errors; Chat SDK's write tools stay gated by default.

## Pattern: Browser Agent over MCP

Give the model a live browser. Any MCP server is a connection; its tools reach the model as `<name>_<tool>` and pass the same gates as every other tool.

```typescript
import { AgentHarness, callModel, loop, until } from '@noetic-tools/core';
import { mcp } from '@noetic-tools/mcp';

const harness = new AgentHarness({
  name: 'browser-agent',
  params: {},
  connections: [mcp({ name: 'browser', command: 'npx', args: ['@playwright/mcp@latest'] })],
  agentGraph: loop({
    id: 'agent',
    steps: [callModel({ id: 'turn', model: 'anthropic/claude-sonnet-4.5', instructions: 'Use the browser.' })],
    until: until.noToolCalls(),
  }),
});

await harness.execute('Open example.com and follow the "More information" link');
```

- A server that declares a profile (`browser@1`) gets eager tools plus `browser_ops` / `browser_call`, a per-turn view of its state (`look`), events, and verification. Pass `mcp(server, { profiles: [browser] })` so the bridge can check the declaration.
- Destructive operations (profile `guarded`) need approval unless `policy.allow` covers them.

## Pattern: Per-User Connections for One Turn

A multi-tenant host gives each turn the user's own servers with their own credentials, instead of building a harness per user. The turn connects them when it starts and releases them when it ends; the model sees the same `<name>_<tool>` names a harness connection would give.

```typescript
import { AgentHarness, callModel, connection, connectionTools } from '@noetic-tools/core';
import { mcp } from '@noetic-tools/mcp';

declare const tokenFor: (userId: string) => Promise<string>;

const harness = new AgentHarness({
  name: 'assistant',
  params: {},
  agentGraph: [
    callModel({ id: 'work', model: 'anthropic/claude-sonnet-4.5' }),
    // A summarizer held away from write tools: it picks only the reads of whatever the turn attached.
    callModel({
      id: 'summary',
      model: 'anthropic/claude-haiku-4.5',
      tools: [connectionTools('linear', { ops: ['get_*', 'list_*'] })],
    }),
  ],
});

const linear = mcp({ name: 'linear', type: 'http', url: 'https://mcp.linear.app/mcp', headers: [{ name: 'Authorization', value: `Bearer ${await tokenFor('u-42')}` }] });
await harness.execute('Summarise my open issues', { threadId: 'u-42', connections: [linear] });
```

- Pick by name (`connectionTools('linear')`) to narrow whatever the harness or turn attached; a name nothing attached is `CONNECTION_UNKNOWN` when the turn starts; a pick made from a different entry under the same name is `CONNECTION_NAME_TAKEN`.
- Many servers at once: `expose: 'call'` on each merges them into one `ops` and one `call` tool taking `target`. A step that picks some of them gets `ops` and `call` cut to those: the `target` enum lists only the picked connections, and a call to any other is refused.

## Pattern: Verified Action (step.verify)

Don't trust "it works" — check it from outside. Declare what must become true, perform the action, and read the answer with its evidence.

```typescript
import { AgentHarness, conditional, connection, step } from '@noetic-tools/core';
import { browser } from '@noetic-tools/profile-browser';
import { net, ui, verifier } from '@noetic-tools/verify';

const app = connection('app', browser, { from: 'browsers', fresh: 'run', setup: { url: previewUrl } });

const login = [
  step.call({ id: 'email', connection: app, op: 'ui.fill', args: { element: 'textbox "Email"', text: 'qa@example.com' } }),
  step.call({ id: 'password', connection: app, op: 'ui.fill', args: { element: 'textbox "Password"', text: secret('app.password') } }),
  step.call({ id: 'sign-in', connection: app, op: 'ui.tap', args: { element: 'button "Sign in"' } }),
];

const checkout = step.verify({
  id: 'checkout',
  subject: app,
  intent: 'Paying places exactly one order',
  expect: [net('POST /api/orders 201').once(), ui('heading "Order confirmed"')],
  never: [net('5xx')],
  act: step.call({ id: 'pay', connection: app, op: 'ui.tap', args: { element: 'button "Pay"' } }),
});

const flow = [...login, checkout];  // an array runs in sequence
// new AgentHarness({ connections: { browsers: { provider, pool: { max: 4 } } }, verification: verifier(), environment: { secrets } })
```

- `outcome` is `pass` / `fail` / `partial` / `unknown`; branch on it (`conditional`, or `$steps.checkout.outcome` in JSON). It never throws for a `no`.
- `gaps` explain an `unknown` (overflowed listener, dropped stream, redacted value, still-in-flight work). A claim already true before `act` is `unknown` — reset state first.
- For a write that must land in a database, add a look-only witness (`witnesses: ['orders']`) and an `x-` sense matcher.
- Run the same check on two platforms with `subject: [ios, android]` — output `{ outcome, subjects }`.

## Pattern: Ask a Person, Wait for the Answer

`step.wait` with `around` starts listening before the question is posted, so a fast reply cannot be missed.

```typescript
import { connection, refId, step, type ContextData, type Ref } from '@noetic-tools/core';
import { chat, ChatMessageSchema } from '@noetic-tools/profile-chat';

const team = connection('team', chat);

const ask = step.call({ id: 'post', connection: team, op: 'chat.post', args: { channel, text: 'Deploy api@1.4?' } });
const approval = step.wait<ContextData, { thread: Ref<'chat.thread'> }>({
  id: 'approval', connection: team, event: 'chat.message.created',
  filter: (e, posted) => {
    const m = ChatMessageSchema.parse(e.payload);
    return refId(m.thread) === refId(posted.thread) && /approve/i.test(m.text);
  },
  timeoutMs: 18e5,
});
const gate = [ask, approval];   // runs in sequence; the wait's input is the post's output
```

If no matching event arrives within `timeoutMs` the wait fails with `step_failed` (leave `timeoutMs` out to wait as long as it takes); an event stream that ends fails it with `connection_unavailable`. Here the wait starts listening only after the post, which is fine for a human reply; wrap the post in `around` when the event can follow the action immediately. A bot that answers every message belongs on `@noetic-tools/chat-sdk`; chat connections are for agents that start conversations or wait on people.

## Pattern: Event-Driven Agent (Triggers + Sources)

```typescript
import { AgentHarness, cron, defineSource } from '@noetic-tools/core';

const deploys = defineSource({ events: { 'deploy.failed': DeployFailedSchema } });

const harness = new AgentHarness({
  name: 'on-call',
  params: {},
  agentGraph: triageLoop,
  connections: { deploys, morning: cron('0 8 * * 1-5', { timezone: 'Europe/London' }) },
  triggerTurnOn: [
    { id: 'failures', connection: 'deploys', event: 'deploy.failed',
      input: (e) => `Deploy failed: ${JSON.stringify(e.payload)}`, thread: (e) => `deploy-${e.id}` },
    { id: 'standup', connection: 'morning', event: 'tick', input: () => 'Summarize overnight incidents' },
  ],
});

await harness.start();                       // a trigger-only harness must start itself; call it again if it rejects
await deploys.emit({ type: 'deploy.failed', id: 'run-42', payload: { service: 'api' } });  // push from host code
```

Each event is delivered once (written to a durable inbox before the cursor moves past it), as a turn whose message id is `<connection>:<trigger>:<event id>`; the event is on the turn as a `noetic:connection_event` item.

### Events from an installed connector

A connector that reports events is an MCP server offering the Events extension
(SEP-3415). Attach it with `mcp(...)` and name its events in `triggerTurnOn`, with
the server-side filter in `arguments`. The server owns identity and grants: it
ends the subscription when access is revoked. Give the harness
`environment.storage` so accepted events survive a crash. Use
`getTriggerOutcomes` to inspect a trigger's events and `replayTriggerEvent` to
run again one whose turn failed, under the same ids.

## Pattern: Connection Workflow as JSON

```json
{
  "version": 1,
  "connections": { "app": { "profile": "browser@^1", "from": "browsers", "fresh": "path", "setup": { "url": "http://localhost:5173" } } },
  "root": { "kind": "sequence", "id": "main", "steps": [
    { "browser.navigate": { "url": "http://localhost:5173/cart" } },
    { "kind": "verify", "id": "checkout", "subject": "app",
      "expect": [{ "net": "POST /api/orders 201", "count": 1 }],
      "act": [{ "ui.tap": { "element": "button \"Pay\"" } }] },
    { "kind": "conditional", "id": "report",
      "routes": [{ "expr": "$steps.checkout.outcome = 'pass'", "target": { "kind": "compute", "id": "ok", "expr": "'checkout ok'" } }],
      "default": { "kind": "callModel", "id": "explain", "instructions": "Explain the failed checkout from the verification gaps." } }
  ] }
}
```

Run it with `parseAndRunWorkflow({ json, harness, ctx, tools, connections: { browsers: { ops: ['ui.*', 'browser.*'], setup: { url: ['http://localhost:*'] } } } })`. A model-written document (`dynamicWorkflow({ connections })`) is only ever shown — and only ever allowed — the allowlisted connections and operations.


### Observe the context window

Subscribe to `harness.getContextStream({ threadId })` to show context as each layer renders. Use the assembly ID to keep overlapping steps separate. The final request event carries the actual provider input or ACP prompt. Each event contains a complete snapshot of the observed window at that point. When a snapshot has `gap: true`, replace the reader's view with that snapshot. Layer authors use their usual recall hooks.
## Named contexts with durable messages

Define layers once in `AgentHarness.contextLayers`. Set `context: 'reviewer'` on the steps that read and write the reviewer's history and layer state. Steps without a name use the unnamed context. Inside ordinary `spawn`, each name refers to the child's own context, seeded with the items passed in by `onSpawn`.

For native messages use a queue-mode channel, a mailbox owned with recipient intake, and publication and delivery checks tied to trusted caller identity. Pin the destination entry revision and generation, and turn the payload into typed input Items. Keep a persistent sweep for accepted messages, expired leases and request replies. For an ask, reject resource dependencies that would keep the recipient from running. Use the held-call continuation and recheck reply access when the caller wakes.
