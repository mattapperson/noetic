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

/** Start opening a session that hears nothing of being stopped. */
function opening(store: AcpSessionStore, live: Promise<AcpLiveSession>): Promise<unknown> {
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
  return store.acquire(store.keyFor(parts), parts, {
    signal: undefined,
    open: () => live,
    stop: () => undefined,
    discard: ({ connection }) => connection.close(),
  });
}

describe('closeAll while a session opens', () => {
  it('stops waiting after 5 seconds, and closes a session that opens later', async () => {
    const store = new AcpSessionStore();
    const launch = Promise.withResolvers<AcpLiveSession>();
    const acquired = opening(store, launch.promise).catch(() => 'failed');
    let closes = 0;
    const startedAt = Date.now();
    await store.closeAll();
    expect(Date.now() - startedAt).toBeWithin(4.9e3, 6e3);

    launch.resolve(
      sessionNoting(() => {
        closes += 1;
      }),
    );
    expect(await acquired).toBe('failed');
    expect(closes).toBe(1);
  }, 10e3);

  it('waits no longer than the open takes to fail', async () => {
    const store = new AcpSessionStore();
    const launch = Promise.withResolvers<AcpLiveSession>();
    const acquired = opening(store, launch.promise).catch(() => 'failed');
    const startedAt = Date.now();
    const closing = store.closeAll();
    launch.reject(new Error('stopped'));
    await closing;
    expect(Date.now() - startedAt).toBeLessThan(1e3);
    expect(await acquired).toBe('failed');
  });

  it('opens nothing after it', async () => {
    const store = new AcpSessionStore();
    await store.closeAll();
    let opens = 0;
    const live = async (): Promise<AcpLiveSession> => {
      opens += 1;
      return sessionNoting(() => undefined);
    };
    const parts = {
      keepAlive: 'step',
      rootId: 'root',
      adapters: {
        subprocess: 'default',
        fs: 'default',
        shell: 'default',
      },
    } as const;
    await expect(
      store.acquire(store.keyFor(parts), parts, {
        signal: undefined,
        open: live,
        stop: () => undefined,
        discard: ({ connection }) => connection.close(),
      }),
    ).rejects.toThrow('closing');
    expect(opens).toBe(0);
  });
});
