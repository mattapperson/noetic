/** A fact the hydrator keeps on a step it built, outside the step's own fields. */
export interface StepMark<T> {
  set(step: object, value: T): void;
  of(step: object): T | undefined;
}

/**
 * A mark kept on the step under a symbol, so a copy made with a spread, as the
 * optimizer makes of every step it changes, still has it.
 */
export function stepMark<T>(name: string): StepMark<T> {
  const key = Symbol(name);
  return {
    set(step, value) {
      Reflect.set(step, key, value);
    },
    of: (step) => Reflect.get(step, key),
  };
}
