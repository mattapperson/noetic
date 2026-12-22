import { describe, expect, it } from 'bun:test';
import type { WebSocketLike } from '../src/schemas/runner-protocol';
import { webSocketFrameLink } from '../src/schemas/runner-protocol';

/** An open socket whose far end never answers the closing handshake. */
class SilentSocket implements WebSocketLike {
  readonly readyState = 1;
  terminated = 0;
  /** Drops the connection, and says so as `ws` does. */
  readonly terminate?: () => void;
  private readonly listeners: Array<{
    type: string;
    listener: (event: { data: unknown; error?: unknown }) => void;
  }> = [];

  constructor(canTerminate: boolean) {
    if (canTerminate) {
      this.terminate = () => {
        this.terminated += 1;
        this.emit('close');
      };
    }
  }

  send(): void {}

  close(): void {}

  addEventListener(
    type: string,
    listener: (event: { data: unknown; error?: unknown }) => void,
  ): void {
    this.listeners.push({
      type,
      listener,
    });
  }

  emit(type: string, error?: unknown): void {
    for (const entry of this.listeners.filter((each) => each.type === type)) {
      entry.listener({
        data: undefined,
        error,
      });
    }
  }
}

describe('closing a WebSocket whose far end is silent', () => {
  it.each([
    true,
    false,
  ])('ends within seconds and says so once (terminate: %s)', async (canTerminate) => {
    const socket = new SilentSocket(canTerminate);
    const link = webSocketFrameLink(socket);
    const reasons: unknown[] = [];
    link.onClose((reason) => reasons.push(reason));
    const started = Date.now();
    await link.close();
    expect(Date.now() - started).toBeLessThan(4e3);
    expect(socket.terminated).toBe(canTerminate ? 1 : 0);
    // The socket's own event comes late, or never.
    socket.emit('close');
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toBeUndefined();
  });

  it('says why a socket that failed closed', () => {
    const socket = new SilentSocket(true);
    const link = webSocketFrameLink(socket);
    const reasons: unknown[] = [];
    link.onClose((reason) => reasons.push(reason));
    const failure = new Error('reset');
    socket.emit('error', failure);
    socket.emit('close');
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toBe(failure);
  });
});
