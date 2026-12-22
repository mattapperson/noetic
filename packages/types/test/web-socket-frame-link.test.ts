import { describe, expect, it } from 'bun:test';
import type { WebSocketLike } from '../src/schemas/runner-protocol';
import { webSocketFrameLink } from '../src/schemas/runner-protocol';

/** An open socket whose far end never answers the closing handshake. */
function silentSocket(canTerminate: boolean): {
  socket: WebSocketLike;
  terminated(): number;
} {
  let terminated = 0;
  const socket: WebSocketLike = {
    readyState: 1,
    send: () => undefined,
    close: () => undefined,
    addEventListener: () => undefined,
    ...(canTerminate
      ? {
          terminate: () => {
            terminated += 1;
          },
        }
      : {}),
  };
  return {
    socket,
    terminated: () => terminated,
  };
}

describe('closing a WebSocket whose far end is silent', () => {
  it.each([
    true,
    false,
  ])('ends within seconds and says so once (terminate: %s)', async (canTerminate) => {
    const { socket, terminated } = silentSocket(canTerminate);
    const link = webSocketFrameLink(socket);
    let closed = 0;
    link.onClose(() => {
      closed += 1;
    });
    const started = Date.now();
    await link.close();
    expect(Date.now() - started).toBeLessThan(4e3);
    expect(closed).toBe(1);
    expect(terminated()).toBe(canTerminate ? 1 : 0);
  });
});
