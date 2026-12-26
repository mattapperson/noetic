/** A clock and timers that move only when a test says so. */

interface VirtualTimer {
  at: number;
  order: number;
  every: number | undefined;
  run: () => void;
}

/** Time that passes only when it is told to. */
export class VirtualClock {
  now = 1e12;
  private readonly timers = new Map<number, VirtualTimer>();
  private nextId = 1;

  /** Replaces the global clock and timers until the returned function is called. */
  install(): () => void {
    const saved = {
      setTimeout: globalThis.setTimeout,
      setInterval: globalThis.setInterval,
      clearTimeout: globalThis.clearTimeout,
      clearInterval: globalThis.clearInterval,
    };
    const savedNow = Date.now;
    const add =
      (repeats: boolean) =>
      (run: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
        const id = this.nextId++;
        this.timers.set(id, {
          at: this.now + Math.max(1, ms),
          order: id,
          every: repeats ? Math.max(1, ms) : undefined,
          run: () => run(...args),
        });
        const handle = {
          id,
          ref: () => handle,
          unref: () => handle,
          hasRef: () => true,
          [Symbol.toPrimitive]: () => id,
        };
        return handle;
      };
    const clear = (handle: unknown): void => {
      this.timers.delete(Number(handle));
    };
    Object.assign(globalThis, {
      setTimeout: add(false),
      setInterval: add(true),
      clearTimeout: clear,
      clearInterval: clear,
    });
    Date.now = () => this.now;
    return () => {
      Object.assign(globalThis, saved);
      Date.now = savedNow;
    };
  }

  /** Run the next timer due within `ms`. Resolves false when there is none. */
  advance(ms: number): boolean {
    let next: VirtualTimer | undefined;
    let nextId = 0;
    for (const [id, timer] of this.timers) {
      if (!next || timer.at < next.at || (timer.at === next.at && timer.order < next.order)) {
        next = timer;
        nextId = id;
      }
    }
    if (!next || next.at > this.now + ms) {
      this.now += ms;
      return false;
    }
    this.now = Math.max(this.now, next.at);
    if (next.every === undefined) {
      this.timers.delete(nextId);
    } else {
      next.at = this.now + next.every;
    }
    next.run();
    return true;
  }
}
