// The id an entry of `paths` gives its path, whatever its steps are called.
// See specs/03-control-flow § Path Ids.

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/context';
import type { ContextData, StepInParallel, Steps } from '@noetic-tools/types';
import { frameworkCast, isNoeticConfigError } from '@noetic-tools/types';
import { inParallel } from '../../src/builders/control-flow-builders';
import { runCode } from '../../src/builders/step-builders';
import { AgentHarness } from '../../src/harness/agent-harness';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { sleep } from '../_helpers';
import type { Dependent, DependentInput, Named, Path } from './_path-fixtures';
import {
  after,
  bareHarness,
  configCode,
  eventually,
  failing,
  path,
  settle,
  summary,
} from './_path-fixtures';

//#region Fixtures

const THREAD = {
  threadId: 't',
};

function named(id: string, step: Steps<ContextData, string, string>): Named {
  return {
    id,
    step,
  };
}

function pathsOf(
  step: StepInParallel<ContextData, string, string>,
): ReturnType<StepInParallel<ContextData, string, string>['paths']> {
  return step.paths('go', bareHarness().createContext());
}

/** Runs an open graph's turn on `paths` until it parks, in a process of its own. */
async function visit(
  storage: StorageAdapter,
  paths: Array<Named | Dependent>,
  start?: true,
): Promise<string> {
  const harness = new AgentHarness({
    name: 'ids',
    params: {},
    agentGraph: inParallel<ContextData, string, string>({
      id: 'tasks',
      mode: 'settle',
      onFailure: 'hold',
      paths,
      merge: (results) => results.map((r) => `${r.stepId}=${r.status}`).join(' '),
    }),
    environment: {
      storage: {
        adapter: storage,
        lease: {
          waitMs: 0,
        },
        park: {
          graceMs: 20,
          autoWake: false,
        },
      },
    },
  });
  if (start) {
    await harness.execute('go', THREAD);
  } else {
    expect(await harness.wake(THREAD)).toEqual([
      't',
    ]);
    await sleep(60);
  }
  await eventually(async () => (await harness.getStoredThread('t'))?.turn?.parked !== undefined);
  const stored = await harness.getStoredThread('t');
  await harness.close();
  return (stored?.paths ?? []).map(({ id, status }) => `${id}:${status}`).join(' ');
}

//#endregion

describe('an entry with an id', () => {
  it('names the path in results and in `dependsOn`, not its steps', async () => {
    const log: string[] = [];
    const harness = bareHarness();
    let seen: DependentInput['outputs'] = {};
    const step = settle([
      named('build', path('compile', log)),
      named('lint', [
        path('format', log),
        path('check', log),
      ]),
      {
        id: 'ship',
        dependsOn: [
          'build',
          'lint',
        ],
        step: runCode<ContextData, DependentInput, string>({
          id: 'upload',
          execute: async (input) => {
            seen = input.outputs;
            return 'shipped';
          },
        }),
      },
    ]);
    expect(await harness.run(step, 'go', harness.createContext())).toBe(
      'build:fulfilled lint:fulfilled ship:fulfilled',
    );
    expect(seen).toEqual({
      build: 'compile-out',
      lint: 'check-out',
    });
    expect(log.sort()).toEqual([
      'check',
      'compile',
      'format',
    ]);
  });

  it('is a sequence with that id, also of one step', () => {
    const only = path('compile', []);
    const [built] = pathsOf(
      settle([
        named('build', only),
      ]),
    );
    assert(built.kind === 'sequence');
    expect(built.id).toBe('build');
    expect(built.steps).toEqual([
      only,
    ]);
  });

  it('keeps a step that is never recorded unrecorded', () => {
    const [built] = pathsOf(
      settle([
        named(
          'build',
          runCode({
            id: 'compile',
            execution: {
              durable: false,
            },
            execute: async () => 'x',
          }),
        ),
      ]),
    );
    expect(built.execution?.durable).toBe(false);
  });

  it('works in a race and in what a function gives', async () => {
    const harness = bareHarness();
    const race = inParallel<ContextData, string, string>({
      id: 'race',
      mode: 'race',
      paths: [
        named('fast', path('one', [])),
      ],
    });
    expect(await harness.run(race, 'go', harness.createContext())).toBe('one-out');
    const made = inParallel<ContextData, string, string>({
      id: 'made',
      mode: 'settle',
      paths: () => [
        named('first', path('one', [])),
        path('two', []),
      ],
      merge: (results) => results.map((r) => r.stepId).join(' '),
    });
    expect(await harness.run(made, 'go', harness.createContext())).toBe('first two');
  });

  it('is refused when a function gives it `dependsOn`', async () => {
    const harness = bareHarness();
    const made = inParallel<ContextData, string, string>({
      id: 'made',
      mode: 'settle',
      paths: () => [
        path('a', []),
        // The type has no such entry: this is what an untyped caller can give.
        frameworkCast<Named>(
          after(
            'b',
            [
              'a',
            ],
            [],
          ),
        ),
      ],
      merge: summary,
    });
    const error = await harness
      .run(made, 'go', harness.createContext())
      .catch((thrown: unknown) => thrown);
    assert(isNoeticConfigError(error));
    expect(error.code).toBe('INVALID_PATH_DEPENDENCY');
  });

  it('is refused when the id is blank', () => {
    expect(
      configCode(() =>
        settle([
          named(' ', path('a', [])),
        ]),
      ),
    ).toBe('EMPTY_STEP_ID');
  });

  it('is refused when its step is none', () => {
    expect(
      configCode(() =>
        settle([
          named('build', []),
        ]),
      ),
    ).toBe('EMPTY_STEP_ARRAY');
    expect(
      configCode(() =>
        settle([
          named('build', frameworkCast<Path>({})),
        ]),
      ),
    ).toBe('INVALID_STEP_IN_ARRAY');
  });

  it('is refused when another path has the id and one has dependencies', () => {
    expect(
      configCode(() =>
        settle([
          named('a', path('one', [])),
          named('a', path('two', [])),
          after(
            'b',
            [
              'a',
            ],
            [],
          ),
        ]),
      ),
    ).toBe('INVALID_PATH_DEPENDENCY');
  });
});

describe('a finished path of an open graph', () => {
  it('stays finished when its step is renamed and given another one', async () => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const log: string[] = [];
    const waiting = named('stuck', failing('stuck-step', log));
    expect(
      await visit(
        storage,
        [
          named('build', path('compile', log)),
          waiting,
        ],
        true,
      ),
    ).toBe('build:done stuck:held');
    log.length = 0;
    expect(
      await visit(storage, [
        named('build', [
          path('compile-all', log),
          path('sign', log),
        ]),
        waiting,
        {
          ...after(
            'ship',
            [
              'build',
            ],
            log,
          ),
          id: 'release',
        },
      ]),
    ).toBe('build:done stuck:held release:done');
    expect(log).toEqual([
      'ship',
    ]);
  });
});
