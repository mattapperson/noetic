/** @public Scope-namespaced storage interface used by context layers. */
export interface ScopedStorage {
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix?: string): Promise<string[]>;
  /**
   * Batch read, always available — the scoped wrapper supplies the fallback so a
   * layer never has to check. Returned keys are scope-relative (the namespace
   * prefix is stripped, as with `list`), and missing keys are absent rather than
   * null.
   */
  getMany<T>(keys: string[]): Promise<Map<string, T>>;
}
