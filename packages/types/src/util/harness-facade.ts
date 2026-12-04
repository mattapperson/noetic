import { frameworkCast } from './framework-cast';

const FACADE_TARGETS = new WeakMap<object, object>();

/**
 * Records `real` as the underlying harness behind a per-call or tracking facade `Proxy`.
 * @internal
 */
export function registerHarnessFacade(facade: object, real: object): void {
  FACADE_TARGETS.set(facade, real);
}

/**
 * Unwraps any per-call or tracking facade chain back to the real harness identity.
 * @internal
 */
export function realHarnessOf<T>(harness: T): T {
  if (typeof harness !== 'object' || harness === null) {
    return harness;
  }
  let current: object = harness;
  let next = FACADE_TARGETS.get(current);
  while (next !== undefined && next !== current) {
    current = next;
    next = FACADE_TARGETS.get(current);
  }
  return frameworkCast<T>(current);
}
