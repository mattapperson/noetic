import type { Step } from '@noetic-tools/core';

/**
 * Where the fields of a sequence's children are named. An array of steps is transparent: its
 * children keep the names they would have as siblings, so wrapping steps in an array never
 * renames a field. An `inParallel` path with an id of its own comes into their names, as two
 * such paths may run steps of the same id.
 */
export function sequencePrefix(
  step: Extract<
    Step,
    {
      kind: 'sequence';
    }
  >,
  prefix: string,
): string {
  const isArray = step.id === step.steps.map(({ id }) => id).join(' > ');
  return isArray ? prefix : `${prefix}${step.id}.`;
}
