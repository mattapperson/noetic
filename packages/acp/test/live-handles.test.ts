import { expect, test } from 'bun:test';
import type { SubprocessEvent } from '@noetic-tools/core';
import { createLiveHandles } from '@noetic-tools/core';
import { createAcpTestRig, RecordingShell, textChunk } from './_helpers';

const prompt = {
  content: [
    {
      type: 'text' as const,
      text: 'go',
    },
  ],
};

test('ACP pipes stream output and survive prompts only while their connection lives', async () => {
  const subprocesses = createLiveHandles();
  const events: SubprocessEvent[] = [];
  subprocesses.subscribe((event) => events.push(event));
  const shell = new RecordingShell();
  shell.script.set('echo', {
    stdout: '日本語',
  });
  shell.script.set('watch', {
    hold: new Promise<void>(() => {}),
  });
  let turns = 0;
  const rig = await createAcpTestRig({
    shell,
    subprocesses,
    script: {
      async onPrompt(conn, { sessionId }) {
        if (++turns === 1) {
          const terminal = await conn.createTerminal({
            sessionId,
            command: 'echo',
            outputByteLimit: 1,
          });
          await terminal.waitForExit();
          await terminal.release();
        }
        await conn.createTerminal({
          sessionId,
          command: 'watch',
        });
      },
    },
  });
  const session = await rig.connection.newSession({
    cwd: '/workspace',
  });
  await session.prompt(prompt);
  const [first] = [
    ...subprocesses.values(),
  ];
  expect(first?.activity).toEqual({
    sessionId: session.sessionId,
    kind: 'command',
    label: 'watch',
  });
  expect(first?.capabilities).toEqual({
    stop: true,
    attach: false,
  });
  expect(subprocesses.attach(first.id)).toBeUndefined();
  await session.prompt(prompt);
  expect([
    ...subprocesses.values(),
  ]).toHaveLength(2);
  expect(await subprocesses.stop(first.id)).toBe(true);
  expect(shell.calls[1]?.options.signal?.aborted).toBe(true);
  expect(shell.calls[2]?.options.signal?.aborted).toBe(false);
  await rig.close();
  expect(shell.calls[2]?.options.signal?.aborted).toBe(true);
  expect([
    ...subprocesses.values(),
  ]).toEqual([]);
  expect(
    events.map((event) => (event.type === 'output' ? event.data : event.handle.status)),
  ).toEqual([
    'running',
    '日本語',
    'completed',
    'running',
    'running',
    'stopped',
    'stopped',
  ]);
});

test('terminal activity uses the known root and child handle, not an arbitrary session id', async () => {
  const subprocesses = createLiveHandles();
  const shell = new RecordingShell();
  shell.script.set('watch', {
    hold: new Promise<void>(() => {}),
  });
  const rig = await createAcpTestRig({
    shell,
    subprocesses,
    script: {
      async onPrompt(conn, { sessionId }) {
        await conn.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: 'subagent_update',
            sessionId: 'worker',
          },
        });
        await conn.createTerminal({
          sessionId: 'worker',
          command: 'watch',
        });
        await conn.createTerminal({
          sessionId: 'foreign',
          command: 'watch',
        });
      },
    },
  });
  try {
    const root = await rig.connection.newSession({
      cwd: '/workspace',
    });
    await root.prompt(prompt);
    const handles = [
      ...subprocesses.values(),
    ];
    expect(handles).toHaveLength(2);
    expect(handles[1].activity).toEqual({
      kind: 'command',
      label: 'watch',
      sessionId: root.sessionId,
      parentId: handles[0].id,
    });
  } finally {
    await rig.close();
  }
  expect(shell.calls.every((call) => call.options.signal?.aborted)).toBe(true);
});

test('session load replays no live work, output, or cancellation rights', async () => {
  const subprocesses = createLiveHandles();
  const events: SubprocessEvent[] = [];
  subprocesses.subscribe((event) => events.push(event));
  const child = {
    sessionUpdate: 'subagent_update' as const,
    sessionId: 'worker',
    state: {
      state: 'running' as const,
    },
  };
  const rig = await createAcpTestRig({
    subprocesses,
    script: {
      capabilities: {
        loadSession: true,
      },
      async beforeLoadSessionAnswer(conn, sessionId) {
        await conn.sessionUpdate({
          sessionId,
          update: {
            ...child,
            capabilities: {
              cancel: {},
            },
          },
        });
        await conn.sessionUpdate(textChunk('worker', 'historical'));
      },
      async onPrompt(conn, { sessionId }) {
        await conn.sessionUpdate({
          sessionId,
          update: child,
        });
        await conn.sessionUpdate(textChunk('worker', 'live'));
      },
    },
  });
  try {
    const session = await rig.connection.loadSession({
      cwd: '/workspace',
      sessionId: 'loaded',
    });
    expect(events).toEqual([]);
    await session.prompt(prompt);
    expect(events.map((event) => (event.type === 'output' ? event.data : event.type))).toEqual([
      'started',
      'live',
    ]);
    expect(await subprocesses.stop(events[0].handle.id)).toBe(false);
  } finally {
    await rig.close();
  }
});

test('another session replaying a child cannot take its live cancellation rights', async () => {
  const subprocesses = createLiveHandles();
  const events: SubprocessEvent[] = [];
  subprocesses.subscribe((event) => events.push(event));
  let ownerId: string;
  const child = {
    sessionUpdate: 'subagent_update' as const,
    sessionId: 'worker',
  };
  const rig = await createAcpTestRig({
    subprocesses,
    script: {
      capabilities: {
        loadSession: true,
      },
      async onPrompt(conn, { sessionId }) {
        if (sessionId !== ownerId) {
          await conn.sessionUpdate(textChunk('worker', 'live again'));
          await conn.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: 'subagent_update',
              sessionId: 'late',
            },
          });
          return;
        }
        await conn.sessionUpdate({
          sessionId,
          update: {
            ...child,
            capabilities: {
              cancel: {},
            },
          },
        });
      },
      async beforeLoadSessionAnswer(conn, sessionId) {
        await conn.sessionUpdate({
          sessionId,
          update: {
            ...child,
            title: 'Historical',
          },
        });
        await conn.sessionUpdate(textChunk('worker', 'history'));
        await conn.sessionUpdate({
          sessionId: 'worker',
          update: {
            ...child,
            sessionId: 'historical-child',
            capabilities: {
              cancel: {},
            },
          },
        });
        await conn.sessionUpdate({
          sessionId: 'historical-child',
          update: {
            ...child,
            sessionId: 'historical-grandchild',
            capabilities: {
              cancel: {},
            },
          },
        });
        await conn.sessionUpdate({
          sessionId: 'late',
          update: child,
        });
      },
    },
  });
  try {
    const owner = await rig.connection.newSession({
      cwd: '/workspace',
    });
    ownerId = owner.sessionId;
    await owner.prompt(prompt);
    for (const sessionId of [
      'worker',
      ownerId,
    ]) {
      await expect(
        rig.connection.loadSession({
          cwd: '/workspace',
          sessionId,
        }),
      ).rejects.toMatchObject({
        data: {
          message: `session is already active: ${sessionId}`,
        },
      });
    }
    expect(rig.calls.loadSession).toEqual([]);
    const [handle] = [
      ...subprocesses.values(),
    ];
    const loaded = await rig.connection.loadSession({
      cwd: '/workspace',
      sessionId: 'loaded',
    });
    await expect(loaded.cancelChild?.('worker')).rejects.toThrow();
    expect(events.map((event) => event.type)).toEqual([
      'started',
    ]);
    await expect(owner.cancelChild?.('historical-child')).rejects.toThrow();
    const other = await rig.connection.newSession({
      cwd: '/workspace',
    });
    await other.prompt(prompt);
    expect(events[1]).toMatchObject({
      type: 'output',
      data: 'live again',
    });
    await expect(other.cancelChild?.('worker')).rejects.toThrow();
    expect(rig.calls.cancel).toEqual([]);
    expect(await subprocesses.stop(handle.id)).toBe(true);
    expect(rig.calls.cancel).toEqual([
      {
        sessionId: 'worker',
      },
    ]);
  } finally {
    await rig.close();
  }
});

test('replay naming an active root cannot grant control over historical descendants', async () => {
  const subprocesses = createLiveHandles();
  let activeId: string;
  const child = {
    sessionUpdate: 'subagent_update' as const,
    sessionId: 'history',
    capabilities: {
      cancel: {},
    },
  };
  const rig = await createAcpTestRig({
    subprocesses,
    script: {
      capabilities: {
        loadSession: true,
      },
      async beforeLoadSessionAnswer(conn, sessionId) {
        await conn.sessionUpdate({
          sessionId,
          update: {
            ...child,
            sessionId: activeId,
          },
        });
        await conn.sessionUpdate({
          sessionId: activeId,
          update: child,
        });
      },
      async onPrompt(conn, { sessionId }) {
        await conn.sessionUpdate({
          sessionId,
          update: {
            ...child,
            sessionId: 'live',
          },
        });
      },
    },
  });
  try {
    const active = await rig.connection.newSession({
      cwd: '/workspace',
    });
    activeId = active.sessionId;
    await rig.connection.loadSession({
      cwd: '/workspace',
      sessionId: 'loaded',
    });
    expect([
      ...subprocesses.values(),
    ]).toHaveLength(0);
    await expect(active.cancelChild?.('history')).rejects.toThrow();
    await active.prompt(prompt);
    const [handle] = [
      ...subprocesses.values(),
    ];
    expect(await subprocesses.stop(handle.id)).toBe(true);
    expect(rig.calls.cancel).toEqual([
      {
        sessionId: 'live',
      },
    ]);
  } finally {
    await rig.close();
  }
});

test('buffered replay cannot publish history or grant control when a child is announced later', async () => {
  const subprocesses = createLiveHandles();
  const events: SubprocessEvent[] = [];
  subprocesses.subscribe((event) => events.push(event));
  const rig = await createAcpTestRig({
    subprocesses,
    script: {
      capabilities: {
        loadSession: true,
      },
      async beforeLoadSessionAnswer(conn) {
        await conn.sessionUpdate(textChunk('late', 'historical'));
        await conn.sessionUpdate(textChunk('other-child', 'concurrent'));
        await conn.sessionUpdate({
          sessionId: 'late',
          update: {
            sessionUpdate: 'subagent_update',
            sessionId: 'nested',
            capabilities: {
              cancel: {},
            },
          },
        });
      },
      async onPrompt(conn, { sessionId }) {
        await conn.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: 'subagent_update',
            sessionId: sessionId === 'loaded' ? 'late' : 'other-child',
          },
        });
        if (sessionId === 'loaded') {
          await conn.sessionUpdate(textChunk('late', 'live'));
        }
      },
    },
  });
  try {
    const session = await rig.connection.loadSession({
      cwd: '/workspace',
      sessionId: 'loaded',
    });
    const other = await rig.connection.newSession({
      cwd: '/workspace',
    });
    await session.prompt(prompt);
    expect(events.map((event) => (event.type === 'output' ? event.data : event.type))).toEqual([
      'started',
      'live',
    ]);
    expect([
      ...subprocesses.values(),
    ]).toHaveLength(1);
    await expect(session.cancelChild?.('nested')).rejects.toThrow();
    expect(rig.calls.cancel).toEqual([]);
    await other.prompt(prompt);
    expect(events.at(-1)).toMatchObject({
      type: 'output',
      data: 'concurrent',
    });
  } finally {
    await rig.close();
  }
});

test('child metadata cannot revive idle work or restore revoked cancellation', async () => {
  const subprocesses = createLiveHandles();
  const events: SubprocessEvent[] = [];
  subprocesses.subscribe((event) => events.push(event));
  let turns = 0;
  const rig = await createAcpTestRig({
    subprocesses,
    script: {
      async onPrompt(conn, { sessionId }) {
        const child = {
          sessionUpdate: 'subagent_update' as const,
          sessionId: 'worker',
        };
        if (++turns === 1) {
          await conn.sessionUpdate({
            sessionId,
            update: {
              ...child,
              state: {
                state: 'running',
              },
              capabilities: {
                cancel: {},
              },
            },
          });
          await conn.sessionUpdate({
            sessionId,
            update: {
              ...child,
              title: 'Review',
            },
          });
          return;
        }
        if (turns === 2) {
          await conn.sessionUpdate({
            sessionId,
            update: {
              ...child,
              capabilities: null,
            },
          });
          return;
        }
        if (turns === 3) {
          await conn.sessionUpdate({
            sessionId,
            update: {
              ...child,
              state: {
                state: 'idle',
                stopReason: 'end_turn',
              },
            },
          });
          await conn.sessionUpdate({
            sessionId,
            update: {
              ...child,
              title: 'Ready',
            },
          });
          return;
        }
        await conn.sessionUpdate({
          sessionId,
          update: {
            ...child,
            state: {
              state: 'running',
            },
          },
        });
      },
    },
  });
  try {
    const session = await rig.connection.newSession({
      cwd: '/workspace',
    });
    await session.prompt(prompt);
    const [first] = [
      ...subprocesses.values(),
    ];
    expect(first.capabilities?.stop).toBe(true);
    await session.prompt(prompt);
    expect(await subprocesses.stop(first.id)).toBe(false);
    await session.prompt(prompt);
    expect([
      ...subprocesses.values(),
    ]).toHaveLength(0);
    expect(events.filter((event) => event.type === 'started')).toHaveLength(1);
    await session.prompt(prompt);
    const [second] = [
      ...subprocesses.values(),
    ];
    expect(second.id).not.toBe(first.id);
    expect(second.capabilities?.stop).toBe(false);
    expect(second.activity?.label).toBe('Ready');
    expect(rig.calls.cancel).toEqual([]);
  } finally {
    await rig.close();
  }
});

test('cyclic announcements cannot orphan cancellable children', async () => {
  const subprocesses = createLiveHandles();
  const rig = await createAcpTestRig({
    subprocesses,
    script: {
      async onPrompt(conn, { sessionId }) {
        for (const [parent, child] of [
          [
            sessionId,
            'outer',
          ],
          [
            'outer',
            'inner',
          ],
          [
            'inner',
            'outer',
          ],
        ] as const) {
          await conn.sessionUpdate({
            sessionId: parent,
            update: {
              sessionUpdate: 'subagent_update',
              sessionId: child,
              capabilities: {
                cancel: {},
              },
            },
          });
        }
      },
    },
  });
  try {
    const session = await rig.connection.newSession({
      cwd: '/workspace',
    });
    await session.prompt(prompt);
    const handles = [
      ...subprocesses.values(),
    ];
    expect(handles).toHaveLength(2);
    for (const handle of handles) {
      expect(await subprocesses.stop(handle.id)).toBe(true);
    }
    expect(rig.calls.cancel).toEqual([
      {
        sessionId: 'outer',
      },
      {
        sessionId: 'inner',
      },
    ]);
  } finally {
    await rig.close();
  }
});

test('nested agents share lineage, require scoped cancellation and go stale on disconnect', async () => {
  const subprocesses = createLiveHandles();
  const events: SubprocessEvent[] = [];
  subprocesses.subscribe((event) => events.push(event));
  let turns = 0;
  const rig = await createAcpTestRig({
    subprocesses,
    script: {
      async onPrompt(conn, { sessionId }) {
        if (++turns === 1) {
          await conn.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: 'subagent_update',
              sessionId: 'child',
              title: 'Review',
              _meta: {
                terminalId: 'trm_forged',
                stop: true,
              },
            },
          });
          await conn.sessionUpdate({
            sessionId: 'child',
            update: {
              sessionUpdate: 'subagent_update',
              sessionId: 'grandchild',
              title: 'Check',
            },
          });
          await conn.sessionUpdate(textChunk('grandchild', 'progress'));
        } else {
          await conn.sessionUpdate({
            sessionId: 'child',
            update: {
              sessionUpdate: 'subagent_update',
              sessionId: 'grandchild',
              capabilities: {
                cancel: turns === 2 ? {} : null,
              },
            },
          });
        }
      },
    },
  });
  const session = await rig.connection.newSession({
    cwd: '/workspace',
  });
  await session.prompt(prompt);
  const [parent, child] = [
    ...subprocesses.values(),
  ];
  expect(child.activity?.parentId).toBe(parent.id);
  expect(child.activity?.sessionId).toBe(session.sessionId);
  expect(subprocesses.attach(parent.id)).toBeUndefined();
  expect(await subprocesses.stop(child.id)).toBe(false);
  await session.prompt(prompt);
  expect(await subprocesses.stop(child.id)).toBe(true);
  await session.prompt(prompt);
  expect(await subprocesses.stop(child.id)).toBe(false);
  expect(rig.calls.cancel).toEqual([
    {
      sessionId: 'grandchild',
    },
  ]);
  await rig.close();
  expect([
    ...subprocesses.values(),
  ]).toEqual([]);
  expect(
    events.map((event) =>
      event.type === 'output'
        ? event.data
        : event.type === 'settled'
          ? event.handle.status
          : event.type,
    ),
  ).toEqual([
    'started',
    'started',
    'progress',
    'updated',
    'updated',
    'stale',
    'stale',
  ]);
});
