// Closing every kept ACP session. See specs/27-acp-agent-steps § Session reuse and lifetime.

import { describe, expect, it } from 'bun:test';
import type { AcpAgentConnection, AcpClientHost, AcpSession } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import type { AcpLiveSession } from '../../src/runtime/acp-session-store';
import { AcpSessionStore } from '../../src/runtime/acp-session-store';

/** A session whose connection only notes that it was closed. */
function sessionNoting(onClose: () => void): AcpLiveSession {
  return {
    connection: frameworkCast<AcpAgentConnection>({
      closed: false,
      close: async () => onClose(),
    }),
    session: frameworkCast<AcpSession>({}),
    host: frameworkCast<AcpClientHost>({}),
    agentId: 'fake',
    keepAlive: 'harness',
    cwd: '/',
    turns: new Set(),
  };
}

/** Start opening a session that replaces a lost one, and hears nothing of being stopped. */
function replacing(store: AcpSessionStore, live: Promise<AcpLiveSession>): Promise<unknown> {
  const parts = {
    keepAlive: 'harness',
    rootId: 'root',
    reuseKey: 'k',
    adapters: {
      subprocess: 'default',
      fs: 'default',
      shell: 'default',
    },
  } as const;
  return store.acquire(store.keyFor(parts), parts, () => live, {
    signal: undefined,
    stop: () => undefined,
    replaces: true,
  });
}

describe('closeAll while a replacement opens', () => {
  it('stops waiting after 5 seconds, and closes a session that opens later', async () => {
    const store = new AcpSessionStore();
    const opening = Promise.withResolvers<AcpLiveSession>();
    const acquired = replacing(store, opening.promise);
    let closes = 0;
    const startedAt = Date.now();
    await store.closeAll();
    expect(Date.now() - startedAt).toBeWithin(4.9e3, 6e3);

    opening.resolve(
      sessionNoting(() => {
        closes += 1;
      }),
    );
    await acquired;
    await Bun.sleep(1);
    expect(closes).toBe(1);
  }, 10e3);

  it('waits no longer than the open takes to fail', async () => {
    const store = new AcpSessionStore();
    const opening = Promise.withResolvers<AcpLiveSession>();
    const acquired = replacing(store, opening.promise).catch(() => 'failed');
    const startedAt = Date.now();
    const closing = store.closeAll();
    opening.reject(new Error('stopped'));
    await closing;
    expect(Date.now() - startedAt).toBeLessThan(1e3);
    expect(await acquired).toBe('failed');
  });
});
