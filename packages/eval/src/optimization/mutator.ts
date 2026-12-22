import type { Step, StepToolEntry } from '@noetic-tools/core';
import { isConnectionEntry, isConnectionPick, isServerToolSpec } from '@noetic-tools/core';

import type { Candidate } from '../types/optimizer';

//#region Helper Functions

function replaceToolListFields(
  tools: StepToolEntry[],
  candidate: Candidate,
  path: string,
): StepToolEntry[] {
  return tools.map((t) => {
    // Server tools (web_search/web_fetch) and connections (whose tools their
    // server names) have no optimizable fields — pass through.
    if (isServerToolSpec(t) || isConnectionPick(t) || isConnectionEntry(t)) {
      return t;
    }
    const name = candidate[`${path}.tools.${t.name}.name`] ?? t.name;
    const description = candidate[`${path}.tools.${t.name}.description`] ?? t.description;
    return {
      ...t,
      name,
      description,
    };
  });
}

function cloneOptimizableChildren(
  children: Step[] | undefined,
  candidate: Candidate,
  path: string,
): Step[] | undefined {
  if (!children) {
    return undefined;
  }
  return children.map((child) => cloneAndReplace(child, candidate, `${path}.`));
}

function cloneAndReplace(step: Step, candidate: Candidate, prefix: string): Step {
  const path = `${prefix}${step.id}`;

  switch (step.kind) {
    case 'callModel': {
      // Only rewrite eager (string / array) forms. Function-form Lazy<T> fields
      // resolve at execution time against a live context, so optimizer candidate
      // substitution cannot apply to them — pass them through unchanged.
      const instructions = candidate[`${path}.instructions`] ?? step.instructions;
      const tools = Array.isArray(step.tools)
        ? replaceToolListFields(step.tools, candidate, path)
        : step.tools;
      return {
        ...step,
        instructions,
        tools,
      };
    }
    case 'decide': {
      // Shared instructions only; question text is not yet a candidate surface.
      const instructions =
        typeof step.instructions === 'function'
          ? step.instructions
          : (candidate[`${path}.instructions`] ?? step.instructions);
      return {
        ...step,
        instructions,
      };
    }
    case 'invokeTool': {
      const name = candidate[`${path}.tool.name`] ?? step.tool.name;
      const description = candidate[`${path}.tool.description`] ?? step.tool.description;
      return {
        ...step,
        tool: {
          ...step.tool,
          name,
          description,
        },
      };
    }
    case 'spawn':
      return {
        ...step,
        child: cloneAndReplace(step.child, candidate, `${path}.`),
      };
    case 'withContext':
      return {
        ...step,
        child: cloneAndReplace(step.child, candidate, `${path}.`),
      };
    case 'loop':
      return {
        ...step,
        steps: step.steps.map((s) => cloneAndReplace(s, candidate, `${path}.`)),
      };
    case 'schedule':
      return {
        ...step,
        step: cloneAndReplace(step.step, candidate, `${path}.`),
      };
    // Transparent, as in field discovery: children keep their sibling paths.
    case 'sequence':
      return {
        ...step,
        steps: step.steps.map((s) => cloneAndReplace(s, candidate, prefix)),
      };
    case 'conditional': {
      const children = cloneOptimizableChildren(step._optimizable, candidate, path);
      // A conditional whose route closes over its children (routeSwitch) must be
      // rebuilt, or the route keeps running the unmutated originals.
      // The hydrator sets options on the built step, which the rebuilt one lacks.
      if (step._rebuild && children) {
        const { route, _optimizable, _rebuild } = step._rebuild(children);
        return {
          ...step,
          route,
          _optimizable,
          _rebuild,
        };
      }
      return {
        ...step,
        _optimizable: children,
      };
    }
    case 'inParallel': {
      const children = cloneOptimizableChildren(step._optimizable, candidate, path);
      return {
        ...step,
        _optimizable: children,
        // A fixed list of paths is what runs, so the new steps take its place.
        ...(step._fixedPaths && children
          ? {
              paths: () => children,
            }
          : {}),
      };
    }
    case 'extract':
    case 'runCode':
      return {
        ...step,
      };
    // An ACP agent step carries its prompt as Lazy<string> — an eager form
    // could in principle be candidate-substituted, but the mutator does not yet
    // model that surface. Pass through unchanged so the optimizer stays a
    // no-op for this kind.
    case 'acp-agent':
    case 'call':
      return {
        ...step,
      };
    // A wait's `around` steps may hold model calls; rewrite them in place.
    case 'wait':
      return {
        ...step,
        around: aroundOf(step.around).map((s) => cloneAndReplace(s, candidate, `${path}.`)),
      };
    // A verify's `act` steps may hold model calls; rewrite them in place. An
    // act built per subject (a function) is not statically known: pass it through.
    case 'verify':
      return typeof step.act === 'function'
        ? {
            ...step,
          }
        : {
            ...step,
            act: aroundOf(step.act).map((s) => cloneAndReplace(s, candidate, `${path}.`)),
          };
  }
}

/** Whether a step-or-steps field is an array; `Array.isArray` does not narrow readonly arrays. */
function isStepList(value: Step | ReadonlyArray<Step>): value is ReadonlyArray<Step> {
  return Array.isArray(value);
}

/** A wait's `around` as a list: one step or an array of steps. */
function aroundOf(around: Step | ReadonlyArray<Step> | undefined): Step[] {
  if (around === undefined) {
    return [];
  }
  return isStepList(around)
    ? [
        ...around,
      ]
    : [
        around,
      ];
}

//#endregion

//#region Public API

export function applyCandidate(step: Step, candidate: Candidate, prefix?: string): Step {
  const pathPrefix = prefix ? `${prefix}.` : '';
  return cloneAndReplace(step, candidate, pathPrefix);
}

//#endregion
