/**
 * The one check behind `inParallel` path dependencies (spec 03 § Path
 * dependencies), shared by the TypeScript builder and the JSON workflow schema.
 */

//#region Types

/** One path of an `inParallel`, as the dependency check reads it. */
export interface PathDependencies {
  readonly id: string;
  /** Ids of the paths this one waits for. Left out when the path declares no dependencies. */
  readonly dependsOn?: ReadonlyArray<string>;
}

/** What is wrong with a set of path dependencies, and the path that shows it. */
export interface PathDependencyProblem {
  readonly index: number;
  readonly message: string;
}

//#endregion

//#region Helpers

function duplicateId(paths: ReadonlyArray<PathDependencies>): PathDependencyProblem | undefined {
  const seen = new Set<string>();
  for (const [index, { id }] of paths.entries()) {
    if (seen.has(id)) {
      return {
        index,
        message: `Two paths have the id '${id}'. Path ids must be unique when a path has dependencies.`,
      };
    }
    seen.add(id);
  }
  return undefined;
}

function badReference(paths: ReadonlyArray<PathDependencies>): PathDependencyProblem | undefined {
  const known = new Set(paths.map((path) => path.id));
  for (const [index, { id, dependsOn }] of paths.entries()) {
    for (const dependency of dependsOn ?? []) {
      if (dependency === id) {
        return {
          index,
          message: `Path '${id}' depends on itself.`,
        };
      }
      if (!known.has(dependency)) {
        return {
          index,
          message: `Path '${id}' depends on '${dependency}', which is not a path of this inParallel. Paths: ${[
            ...known,
          ].join(', ')}.`,
        };
      }
    }
  }
  return undefined;
}

/**
 * The ids of a dependency cycle, first id repeated at the end. Every path left
 * once those with no unfinished dependencies are removed waits on another one
 * left, so following those edges must come back around.
 */
function findCycle(paths: ReadonlyArray<PathDependencies>): string[] | undefined {
  const left = new Map(
    paths.map((path) => [
      path.id,
      path.dependsOn ?? [],
    ]),
  );
  let removed = true;
  while (removed) {
    removed = false;
    for (const [id, dependsOn] of left) {
      if (!dependsOn.some((dependency) => left.has(dependency))) {
        left.delete(id);
        removed = true;
      }
    }
  }
  const trail: string[] = [];
  let current: string | undefined = left.keys().next().value;
  while (current !== undefined && !trail.includes(current)) {
    trail.push(current);
    current = left.get(current)?.find((dependency) => left.has(dependency));
  }
  return current === undefined
    ? undefined
    : [
        ...trail.slice(trail.indexOf(current)),
        current,
      ];
}

//#endregion

//#region Public API

/**
 * The first problem in the dependencies between `paths`: a duplicate id, a path
 * that depends on itself, an unknown id, or a cycle. `undefined` when they can
 * run, or when no path declares dependencies.
 */
export function pathDependencyProblem(
  paths: ReadonlyArray<PathDependencies>,
): PathDependencyProblem | undefined {
  if (!paths.some((path) => path.dependsOn !== undefined)) {
    return undefined;
  }
  const problem = duplicateId(paths) ?? badReference(paths);
  if (problem) {
    return problem;
  }
  const cycle = findCycle(paths);
  if (!cycle) {
    return undefined;
  }
  return {
    index: paths.findIndex((path) => path.id === cycle[0]),
    message: `Path dependencies form a cycle: ${cycle.join(' -> ')}.`,
  };
}

//#endregion
