import type { ContextData } from '@noetic-tools/context';
import type {
  Context,
  DependentPath,
  ExecuteStepFn,
  NamedPath,
  Step,
  StepConditional,
  StepInParallel,
  StepInParallelAll,
  StepInParallelRace,
  StepInParallelSettle,
  Steps,
} from '@noetic-tools/types';
import { frameworkCast, NoeticConfigError, pathDependencyProblem } from '@noetic-tools/types';
import { getDefaultRegistrar } from '../types/step-registrar';
import { toNamedStep, toStep } from './sequence';

//#region Types

/**
 * Options for `inParallel()`, one shape per mode. `merge` is required for `all`
 * and `settle` and absent for `race`.
 * @public
 */
export type InParallelOpts<TContext = ContextData, I = unknown, O = unknown> =
  | InParallelRaceOpts<TContext, I, O>
  | InParallelAllOpts<TContext, I, O>
  | InParallelSettleOpts<TContext, I, O>;

/** Each parallel path is a step, or an array of steps run in sequence, with or without an id of its own. */
type PathEntry<TContext, I, O> = Steps<TContext, I, O> | NamedPath<TContext, I, O>;
type PathList<TContext, I, O> = ReadonlyArray<PathEntry<TContext, I, O>>;
type PathFactory<TContext, I, O> = (
  input: I,
  ctx: Context<TContext>,
) => Array<PathEntry<TContext, I, O>>;
/** A fixed list of paths may hold entries that wait for other paths (spec 03 § Path dependencies). */
type OrderedPathList<TContext, I, O> = ReadonlyArray<
  PathEntry<TContext, I, O> | DependentPath<TContext, I, O>
>;

type InParallelRaceOpts<TContext, I, O> = Omit<
  StepInParallelRace<TContext, I, O>,
  'kind' | 'paths'
> & {
  paths: PathFactory<TContext, I, O> | PathList<TContext, I, O>;
};
type InParallelAllOpts<TContext, I, O> = Omit<
  StepInParallelAll<TContext, I, O>,
  'kind' | 'paths' | '_dependsOn'
> & {
  paths: PathFactory<TContext, I, O> | OrderedPathList<TContext, I, O>;
};
type InParallelSettleOpts<TContext, I, O> = Omit<
  StepInParallelSettle<TContext, I, O>,
  'kind' | 'paths' | '_dependsOn'
> & {
  paths: PathFactory<TContext, I, O> | OrderedPathList<TContext, I, O>;
};

/**
 * @public Options for `conditional()`. `route` may pick a step or an array of
 * steps run in sequence.
 */
export type ConditionalOpts<TContext = ContextData, I = unknown, O = unknown> = Omit<
  StepConditional<TContext, I, O>,
  'kind' | 'route'
> & {
  route: (
    input: I,
    ctx: Context<TContext>,
    run: ExecuteStepFn,
  ) => Steps<TContext, I, O> | null | Promise<Steps<TContext, I, O> | null>;
};

//#endregion

//#region Paths

function isPathObject<TContext, I, O>(
  entry: OrderedPathList<TContext, I, O>[number],
): entry is NamedPath<TContext, I, O> | DependentPath<TContext, I, O> {
  return !Array.isArray(entry) && !('kind' in entry);
}

function invalidDependency(parallelId: string, problem: string): NoeticConfigError {
  return new NoeticConfigError({
    code: 'INVALID_PATH_DEPENDENCY',
    message: `inParallel() '${parallelId}': ${problem}`,
    hint: "Each 'dependsOn' lists ids of other paths of the same inParallel, without a cycle, in mode 'all' or 'settle'.",
  });
}

/** The step a path runs, which has the path's id. */
function pathStep<TContext, I, O>(
  parallelId: string,
  entry: OrderedPathList<TContext, I, O>[number],
): Step<TContext, I, O> {
  if (!isPathObject(entry)) {
    return toStep<TContext, I, O>(entry);
  }
  // The interpreter gives a dependent path's step the `DependentPathInput` it takes.
  const steps = frameworkCast<Steps<TContext, I, O>>(entry.step);
  if (entry.id === undefined) {
    return toStep(steps);
  }
  if (entry.id.trim() === '') {
    throw new NoeticConfigError({
      code: 'EMPTY_STEP_ID',
      message: `inParallel() '${parallelId}' has a path with an empty id.`,
      hint: "Give the path an id that no other path has, or leave 'id' out to use its step's.",
    });
  }
  return toNamedStep(entry.id, steps);
}

/**
 * Reads a fixed list of paths: its steps, and for each the indices of the paths
 * it waits for when the list declares any dependencies.
 *
 * @throws `NoeticConfigError` with code `INVALID_PATH_DEPENDENCY`.
 */
function readPathList<TContext, I, O>(
  opts: {
    id: string;
    mode: StepInParallel['mode'];
  },
  entries: OrderedPathList<TContext, I, O>,
): {
  steps: Step<TContext, I, O>[];
  dependsOn?: Array<number[] | undefined>;
} {
  const paths = entries.map((entry) => {
    const step = pathStep(opts.id, entry);
    return {
      id: step.id,
      step,
      dependsOn: isPathObject(entry) ? entry.dependsOn : undefined,
    };
  });
  const steps = paths.map((path) => path.step);
  if (!paths.some((path) => path.dependsOn !== undefined)) {
    return {
      steps,
    };
  }
  const problem =
    opts.mode === 'race'
      ? "A 'race' takes the first path to finish, so its paths cannot depend on each other."
      : pathDependencyProblem(paths)?.message;
  if (problem) {
    throw invalidDependency(opts.id, problem);
  }
  const indexOf = new Map(
    paths.map((path, index) => [
      path.id,
      index,
    ]),
  );
  return {
    steps,
    dependsOn: paths.map((path) =>
      path.dependsOn?.flatMap((id) => {
        const index = indexOf.get(id);
        return index === undefined
          ? []
          : [
              index,
            ];
      }),
    ),
  };
}

/** The step fields that `opts.paths` sets, for a factory or a fixed list. */
function pathFields<TContext, I, O>(
  opts: InParallelOpts<TContext, I, O>,
): Partial<
  Pick<StepInParallelAll<TContext, I, O>, 'paths' | '_dependsOn' | '_optimizable' | '_fixedPaths'>
> {
  const paths = opts.paths;
  if (typeof paths === 'function') {
    return {
      paths: (input, ctx) =>
        paths(input, ctx).map((path) => {
          if (isPathObject(path) && path.dependsOn !== undefined) {
            throw invalidDependency(
              opts.id,
              "Paths given by a function cannot depend on each other: list them in an array to use 'dependsOn'.",
            );
          }
          return pathStep(opts.id, path);
        }),
    };
  }
  const { steps, dependsOn } = readPathList(opts, paths);
  return {
    paths: () => steps,
    _dependsOn: dependsOn,
    _optimizable: frameworkCast<Step<TContext>[]>(steps),
    _fixedPaths: true,
  };
}

//#endregion

/**
 * Creates a parallel execution step that races paths and returns the first result.
 *
 * @public
 * @param opts.id - Unique step identifier used in traces and error messages.
 * @param opts.mode - Must be `'race'`: first path to resolve wins, others are cancelled.
 * @param opts.paths - The paths: an array, or a factory `(input, ctx) => Step[]`. An entry
 *   `{ id, step }` gives its path an id that stays when the step is renamed.
 * @param opts.concurrency - Optional maximum number of paths to run simultaneously.
 * @returns A `StepInParallelRace` step.
 * @throws `NoeticConfigError` with code `EMPTY_STEP_ID` if `id` or the id of a path is empty.
 */
export function inParallel<TContext = ContextData, I = unknown, O = unknown>(
  opts: InParallelRaceOpts<TContext, I, O>,
): StepInParallelRace<TContext, I, O>;

/**
 * Creates a parallel execution step that waits for all paths and merges results.
 *
 * @public
 * @param opts.id - Unique step identifier used in traces and error messages.
 * @param opts.mode - Must be `'all'`: waits for every path; fails on any error.
 * @param opts.paths - The paths: an array, or a factory `(input, ctx) => Step[]`. An entry
 *   `{ id, step }` gives its path an id that stays when the step is renamed. In an array, an
 *   entry `{ step, dependsOn }` starts once the paths named in `dependsOn` have completed, and
 *   its step takes `{ input, outputs }`.
 * @param opts.merge - Combines all path results into a single output value.
 * @param opts.concurrency - Optional maximum number of paths to run simultaneously.
 * @returns A `StepInParallelAll` step.
 * @throws `NoeticConfigError` with code `EMPTY_STEP_ID` if `id` or the id of a path is empty.
 * @throws `NoeticConfigError` with code `MISSING_MERGE_FUNCTION` if `merge` is not provided.
 * @throws `NoeticConfigError` with code `INVALID_PATH_DEPENDENCY` if a `dependsOn` names an unknown
 *   path or its own, path ids repeat, or the dependencies form a cycle.
 */
export function inParallel<TContext = ContextData, I = unknown, O = unknown>(
  opts: InParallelAllOpts<TContext, I, O>,
): StepInParallelAll<TContext, I, O>;

/**
 * Creates a parallel execution step that waits for all paths, collecting errors as results. A path whose
 * dependency did not complete is reported as `skipped`; paths that do not depend on it still run.
 *
 * @public
 * @param opts.id - Unique step identifier used in traces and error messages.
 * @param opts.mode - Must be `'settle'`: waits for every path; errors are captured, not thrown.
 * @param opts.paths - The paths: an array, or a factory `(input, ctx) => Step[]`. An entry
 *   `{ id, step }` gives its path an id that stays when the step is renamed. In an array, an
 *   entry `{ step, dependsOn }` starts once the paths named in `dependsOn` have completed, and
 *   its step takes `{ input, outputs }`.
 * @param opts.merge - Combines settled results (successes and failures) into a single output.
 * @param opts.concurrency - Optional maximum number of paths to run simultaneously.
 * @returns A `StepInParallelSettle` step.
 * @throws `NoeticConfigError` with code `EMPTY_STEP_ID` if `id` or the id of a path is empty.
 * @throws `NoeticConfigError` with code `MISSING_MERGE_FUNCTION` if `merge` is not provided.
 * @throws `NoeticConfigError` with code `INVALID_PATH_DEPENDENCY` if a `dependsOn` names an unknown
 *   path or its own, path ids repeat, or the dependencies form a cycle.
 */
export function inParallel<TContext = ContextData, I = unknown, O = unknown>(
  opts: InParallelSettleOpts<TContext, I, O>,
): StepInParallelSettle<TContext, I, O>;

export function inParallel<TContext = ContextData, I = unknown, O = unknown>(
  opts: InParallelOpts<TContext, I, O>,
): StepInParallel<TContext, I, O> {
  if (!opts.id || opts.id.trim() === '') {
    throw new NoeticConfigError({
      code: 'EMPTY_STEP_ID',
      message: 'inParallel() requires a non-empty id.',
      hint: 'Pass a unique string as the id field, e.g. inParallel({ id: "my-inParallel", ... }).',
    });
  }
  if ((opts.mode === 'all' || opts.mode === 'settle') && !opts.merge) {
    throw new NoeticConfigError({
      code: 'MISSING_MERGE_FUNCTION',
      message: `inParallel() mode '${opts.mode}' requires a merge function.`,
      hint: 'Provide a merge function that combines path results into a single output.',
    });
  }
  const built = frameworkCast<StepInParallel<TContext, I, O>>({
    kind: 'inParallel',
    ...opts,
    ...pathFields(opts),
  });
  getDefaultRegistrar().register(built);
  return built;
}

/**
 * Creates a conditional routing step that selects the next step at runtime.
 *
 * @public
 * @param opts.id - Unique step identifier used in traces and error messages.
 * @param opts.route - Routing function `(input, ctx, run) => Step | null`. Returns the next step
 *   to execute, or `null` to skip (pass input through as output). May be async. `run`
 *   executes a step through the interpreter, for routes that must run one to choose.
 * @returns A `StepConditional` step.
 * @throws `NoeticConfigError` with code `EMPTY_STEP_ID` if `id` is empty.
 * @throws `NoeticConfigError` with code `MISSING_ROUTE_FUNCTION` if `route` is not provided.
 */
export function conditional<TContext = ContextData, I = unknown, O = unknown>(
  opts: ConditionalOpts<TContext, I, O>,
): StepConditional<TContext, I, O> {
  if (!opts.id || opts.id.trim() === '') {
    throw new NoeticConfigError({
      code: 'EMPTY_STEP_ID',
      message: 'conditional() requires a non-empty id.',
      hint: 'Pass a unique string as the id field, e.g. conditional({ id: "my-conditional", ... }).',
    });
  }
  if (!opts.route) {
    throw new NoeticConfigError({
      code: 'MISSING_ROUTE_FUNCTION',
      message: 'conditional() requires a route function.',
      hint: 'Provide a route function that selects the next step at runtime.',
    });
  }
  const route = opts.route;
  const built: StepConditional<TContext, I, O> = {
    kind: 'conditional',
    ...opts,
    route: async (input, ctx, run) => {
      const picked = await route(input, ctx, run);
      return picked === null ? null : toStep(picked);
    },
  };
  getDefaultRegistrar().register(built);
  return built;
}
