/** Runs changes to the same key one after another in this process. */
export class KeyedQueue {
  private readonly tails = new Map<string, Promise<unknown>>();

  /** Run `change` after every earlier change to `key`, whether or not that one failed. */
  run<T>(key: string, change: () => Promise<T>): Promise<T> {
    const turn = (this.tails.get(key) ?? Promise.resolve()).catch(() => undefined).then(change);
    this.tails.set(key, turn);
    const forget = (): void => {
      if (this.tails.get(key) === turn) {
        this.tails.delete(key);
      }
    };
    turn.then(forget, forget);
    return turn;
  }
}
