import { describe, expect, test } from 'bun:test';
import type { AcpAgent, ContextData, Step, WorkflowNode } from '@noetic-tools/core';
import {
  AgentHarness,
  callModel,
  hydrateWorkflow,
  inParallel,
  spawn,
  step,
} from '@noetic-tools/core';
import { frameworkCast } from '@noetic-tools/core/unstable';
import { discoverFields } from '../../src/optimization/field-discovery';
import { applyCandidate } from '../../src/optimization/mutator';

function mockAcpAgent(agentId: string): AcpAgent {
  return {
    specificationVersion: 'acp-v1',
    agentId,
    async connect() {
      throw new Error('the optimizer never connects to an agent');
    },
  };
}

function getCallModelInstructions(s: Step): string | undefined {
  if (s.kind !== 'callModel') {
    throw new Error(`Expected callModel step, got ${s.kind}`);
  }
  const { instructions } = s;
  if (typeof instructions === 'function') {
    throw new Error(
      'Expected eager string instructions on callModel step, got function-form Lazy getter',
    );
  }
  return instructions;
}

function getCallModelModel(s: Step): string {
  if (s.kind !== 'callModel') {
    throw new Error(`Expected callModel step, got ${s.kind}`);
  }
  const { model } = s;
  if (typeof model !== 'string') {
    throw new Error('Expected eager string model on callModel step');
  }
  return model;
}

function getSpawnChild(s: Step): Step {
  if (s.kind !== 'spawn') {
    throw new Error(`Expected spawn step, got ${s.kind}`);
  }
  return s.child;
}

describe('applyCandidate', () => {
  test('tells the steps of two inParallel paths apart by the ids of the paths', () => {
    const ask = (instructions: string) =>
      callModel<ContextData, string, string>({
        id: 'ask',
        model: 'test-model',
        instructions,
      });
    const graph = inParallel<ContextData, string, string>({
      id: 'g',
      mode: 'all',
      paths: [
        {
          id: 'fr',
          step: ask('French'),
        },
        {
          id: 'de',
          step: ask('German'),
        },
      ],
      merge: (results) => results.join(' '),
    });
    const erased = frameworkCast<Step>(graph);
    const instructions = (step: Step) =>
      discoverFields(step, '').map(({ path, value }) => `${path}=${value}`);
    expect(instructions(erased)).toEqual([
      'g.fr.ask.instructions=French',
      'g.de.ask.instructions=German',
    ]);
    const changed = applyCandidate(erased, {
      'g.fr.ask.instructions': 'Better French',
    });
    expect(instructions(changed)).toEqual([
      'g.fr.ask.instructions=Better French',
      'g.de.ask.instructions=German',
    ]);
  });

  test('replaces instructions in StepCallModel', () => {
    const callModelStep: Step = {
      kind: 'callModel',
      id: 'my-llm',
      model: 'test-model',
      instructions: 'Original prompt',
    };

    const result = applyCandidate(callModelStep, {
      'my-llm.instructions': 'Optimized prompt',
    });

    expect(result.kind).toBe('callModel');
    expect(getCallModelInstructions(result)).toBe('Optimized prompt');
  });

  test('does not mutate the original step', () => {
    const callModelStep: Step = {
      kind: 'callModel',
      id: 'my-llm',
      model: 'test-model',
      instructions: 'Original prompt',
    };

    applyCandidate(callModelStep, {
      'my-llm.instructions': 'Optimized prompt',
    });

    expect(getCallModelInstructions(callModelStep)).toBe('Original prompt');
  });

  test('replaces instructions in nested StepSpawn > StepCallModel', () => {
    const callModelStep: Step = {
      kind: 'callModel',
      id: 'inner-llm',
      model: 'test-model',
      instructions: 'Inner original',
    };

    const spawnStep = spawn({
      id: 'outer-spawn',
      child: callModelStep,
    });

    const result = applyCandidate(spawnStep, {
      'outer-spawn.inner-llm.instructions': 'Inner optimized',
    });

    expect(result.kind).toBe('spawn');
    const child = getSpawnChild(result);
    expect(getCallModelInstructions(child)).toBe('Inner optimized');
  });

  test('preserves fields not in the candidate map', () => {
    const callModelStep: Step = {
      kind: 'callModel',
      id: 'my-llm',
      model: 'test-model',
      instructions: 'Keep this',
    };

    const result = applyCandidate(callModelStep, {});

    expect(result.kind).toBe('callModel');
    expect(getCallModelInstructions(result)).toBe('Keep this');
    expect(getCallModelModel(result)).toBe('test-model');
  });

  test('clones runCode step without error', () => {
    const runCodeStep: Step = {
      kind: 'runCode',
      id: 'my-run',
      execute: async (input: unknown) => input,
    };

    const result = applyCandidate(runCodeStep, {});

    expect(result.kind).toBe('runCode');
    expect(result.id).toBe('my-run');
    expect(result).not.toBe(runCodeStep);
  });

  // Regression: adding a step kind to the `Step` union once made
  // `cloneAndReplace` non-exhaustive — tsc failed with TS2366, and at runtime
  // the missing case returned `undefined` for any such step the optimizer
  // touched. Lock in the pass-through behaviour for the ACP agent kind.
  describe('acp-agent step kind (regression)', () => {
    test('clones an acp-agent step without throwing or returning undefined', () => {
      const original = step.acpAgent({
        id: 'cc',
        agent: mockAcpAgent('claude-code'),
        prompt: 'do a thing',
      });

      const result: Step | undefined = applyCandidate(original, {});

      expect(result).toBeDefined();
      expect(result.kind).toBe('acp-agent');
      expect(result.id).toBe(original.id);
    });

    test('an acp-agent step nested in a spawn is cloned through', () => {
      const original = spawn({
        id: 'outer',
        child: step.acpAgent({
          id: 'inner',
          agent: mockAcpAgent('codex'),
          prompt: 'do a thing',
        }),
      });

      const result: Step | undefined = applyCandidate(original, {});

      expect(result).toBeDefined();
      expect(result.kind).toBe('spawn');
    });
  });
});

test('a fixed list of inParallel paths runs the steps the candidate changed', () => {
  const root = inParallel<ContextData, unknown, unknown>({
    id: 'both',
    mode: 'settle',
    paths: [
      callModel({
        id: 'a',
        model: 'm',
        instructions: 'old',
      }),
      {
        step: callModel({
          id: 'b',
          model: 'm',
          instructions: 'old',
        }),
        dependsOn: [
          'a',
        ],
      },
    ],
    merge: () => '',
  });
  const changed = applyCandidate(root, {
    'both.b.instructions': 'new',
  });
  if (changed.kind !== 'inParallel' || changed.mode === 'race') {
    throw new Error('expected a settle inParallel');
  }
  const ctx = new AgentHarness({
    name: 'h',
    params: {},
  }).createContext();
  expect(changed.paths('', ctx).map(getCallModelInstructions)).toEqual([
    'old',
    'new',
  ]);
  expect(changed._dependsOn).toEqual([
    undefined,
    [
      0,
    ],
  ]);
});

test('a hydrated inParallel keeps the options its node declares', () => {
  const execution = {
    durable: false,
    retry: {
      maxAttempts: 3,
      backoff: 'fixed',
      initialDelay: 1,
    },
  } as const;
  const root = hydrateWorkflow(
    {
      version: 1,
      root: {
        kind: 'inParallel',
        id: 'both',
        mode: 'all',
        merge: 'concat',
        emitItems: true,
        execution,
        paths: [
          {
            kind: 'callModel',
            id: 'a',
            model: 'm',
            instructions: 'old',
          },
        ],
      },
    },
    {
      tools: new Map(),
      executeStep: () => Promise.reject(new Error('nothing runs')),
    },
  );
  const changed = applyCandidate(frameworkCast<Step>(root), {
    'both.a.instructions': 'new',
  });
  if (changed.kind !== 'inParallel') {
    throw new Error('expected an inParallel');
  }
  const ctx = new AgentHarness({
    name: 'h',
    params: {},
  }).createContext();
  expect(changed.paths('', ctx).map(getCallModelInstructions)).toEqual([
    'new',
  ]);
  expect(changed.execution).toEqual(execution);
  expect(changed.emitItems).toBe(true);
});

/** A loop that ends once node `a` or `sw` is on record for `$steps`. */
function untilRecorded(id: string, body: WorkflowNode): Step {
  return frameworkCast<Step>(
    hydrateWorkflow(
      {
        version: 1,
        root: {
          kind: 'loop',
          id: 'l',
          maxIterations: 3,
          until: {
            kind: 'any',
            predicates: [
              {
                kind: 'expr',
                expr: `$steps.${id} = "A"`,
              },
            ],
          },
          body,
        },
      },
      {
        tools: new Map(),
        executeStep: () => Promise.reject(new Error('nothing runs')),
      },
    ),
  );
}

const A: WorkflowNode = {
  kind: 'compute',
  id: 'a',
  expr: '"A"',
};

test.each([
  [
    'inParallel path',
    'a',
    {
      kind: 'inParallel',
      id: 'p',
      mode: 'all',
      merge: 'concat',
      paths: [
        A,
      ],
    } satisfies WorkflowNode,
  ],
  [
    'routeSwitch',
    'sw',
    {
      kind: 'routeSwitch',
      id: 'sw',
      decide: {
        kind: 'decide',
        id: 'pick',
        questions: {
          team: {
            type: 'choice',
            instructions: 'Which team?',
            choices: {
              x: 'X',
              y: 'Y',
            },
          },
        },
      },
      on: 'team',
      cases: {
        x: A,
        y: A,
      },
      uncertain: A,
    } satisfies WorkflowNode,
  ],
])('a changed %s of a document is still recorded for $steps', async (_name, id, body) => {
  const harness = new AgentHarness({
    name: 'h',
    params: {},
    decisionModel: 'm',
    _testDecide: async (request) => ({
      answers: {
        team: {
          type: 'choice',
          value: 'x',
          confidence: 1,
          probabilities: {
            x: 1,
            y: 0,
          },
        },
      },
      source: 'native',
      modelId: request.model,
      usage: {
        inputTokens: 1,
        outputTokens: 0,
      },
    }),
  });
  const changed = applyCandidate(untilRecorded(id, body), {});
  expect(await harness.run(changed, 'go', harness.createContext())).toBe('A');
});

test('a fixed inParallel keeps what a copy of it changed', () => {
  const root = {
    ...inParallel<ContextData, unknown, unknown>({
      id: 'p',
      mode: 'race',
      paths: [
        callModel({
          id: 'a',
          model: 'm',
          instructions: 'old',
        }),
      ],
    }),
    id: 'mine',
    concurrency: 1,
  };
  const changed = applyCandidate(root, {
    'mine.a.instructions': 'new',
  });
  expect(changed).toMatchObject({
    id: 'mine',
    concurrency: 1,
  });
});
