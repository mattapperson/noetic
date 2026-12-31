/**
 * The host's end of a remote runner, against a scripted runner: every frame
 * it sends is a `HostFrame`, and a `process` request settles from the
 * runner's `exit` frame.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { Server } from 'node:http';
import { createServer } from 'node:http';
import type { AcpWhenHostExits, FrameLink, HostFrame, RunnerFrame } from '@noetic-tools/types';
import {
  HostFrameSchema,
  isAcpConnectError,
  isNoeticConfigError,
  RunnerFrameSchema,
  toBase64,
} from '@noetic-tools/types';
import {
  bridgeTarget,
  createRunnerSubprocessAdapter,
} from '../../src/adapters/runner-subprocess-adapter';

//#region Fixtures

/** A runner that answers each `start` with the output and exit code `run` gives the command. */
function scriptedRunner(
  run: (command: string) => {
    stdout: string;
    code: number;
  },
): {
  dial: () => Promise<FrameLink>;
  sent: HostFrame[];
  closed: () => number;
} {
  const sent: HostFrame[] = [];
  let closed = 0;
  const dial = async (): Promise<FrameLink> => {
    let deliver: (frame: unknown) => void = () => undefined;
    const closeListeners: Array<() => void> = [];
    const reply = (frame: RunnerFrame): void => {
      // The host must take exactly what a runner may send.
      deliver(RunnerFrameSchema.parse(frame));
    };
    const answer = (frame: HostFrame): void => {
      if (frame.t !== 'start') {
        return;
      }
      const outcome = run(frame.command);
      reply({
        t: 'started',
        id: frame.id,
      });
      reply({
        t: 'stdout',
        id: frame.id,
        data: toBase64(new TextEncoder().encode(outcome.stdout)),
      });
      reply({
        t: 'exit',
        id: frame.id,
        code: outcome.code,
      });
    };
    return {
      send(frame) {
        // Every frame the host sends must be one a runner takes.
        const parsed = HostFrameSchema.parse(frame);
        sent.push(parsed);
        queueMicrotask(() => answer(parsed));
      },
      onFrame(listener) {
        deliver = listener;
      },
      onClose(listener) {
        closeListeners.push(() => listener());
      },
      async close() {
        closed += 1;
        for (const listener of closeListeners) {
          listener();
        }
      },
    };
  };
  return {
    dial,
    sent,
    closed: () => closed,
  };
}

/** A runner the test answers by hand; `log` holds the frames it got and `closed`, in order. */
function manualRunner(): {
  dial: () => Promise<FrameLink>;
  reply: (frame: RunnerFrame) => void;
  log: string[];
  /** The link drops, as when the runner or the network goes away. */
  drop: () => void;
} {
  const log: string[] = [];
  let deliver: (frame: unknown) => void = () => undefined;
  const closeListeners: Array<() => void> = [];
  return {
    log,
    drop: () => {
      for (const listener of closeListeners) {
        listener();
      }
    },
    reply: (frame) => deliver(RunnerFrameSchema.parse(frame)),
    dial: async () => ({
      send(frame) {
        const sent = HostFrameSchema.parse(frame);
        log.push(sent.t === 'keep' ? `keep:${sent.whenHostExits}` : `${sent.t} ${sent.id}`);
      },
      onFrame(listener) {
        deliver = listener;
      },
      onClose(listener) {
        closeListeners.push(() => listener());
      },
      async close() {
        log.push('closed');
        for (const listener of closeListeners) {
          listener();
        }
      },
    }),
  };
}

const REATTACH = {
  kind: 'test-keeper',
};

/** An open link to `runner` with one agent (`h2`) launched through it. */
async function launched(runner: ReturnType<typeof manualRunner>, signal: AbortSignal) {
  const link = await createRunnerSubprocessAdapter(runner.dial).open({
    signal,
    whenHostExits: 'stop',
  });
  const launching = link.launch({
    command: 'agent',
  });
  runner.reply({
    t: 'started',
    id: 'h2',
    reattach: REATTACH,
  });
  return {
    link,
    agent: await launching,
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

const quiet = () => ({
  stdout: '',
  code: 0,
});

//#endregion

describe('createRunnerSubprocessAdapter', () => {
  it('runs a process request as a spawn on the runner and settles from its exit frame', async () => {
    const runner = scriptedRunner(quiet);
    const adapter = createRunnerSubprocessAdapter(runner.dial);
    const spawned = await adapter.spawn({
      command: 'make',
      args: [
        'build',
      ],
      cwd: '/work',
      env: {
        KEEP: 'yes',
        DROP: undefined,
      },
    });
    const settled = await spawned.settled;
    expect(settled.status).toBe('completed');
    expect(settled.metadata).toMatchObject({
      runtime: 'runner',
      command: 'make',
      exitCode: 0,
    });
    expect(runner.sent.map((frame) => frame.t)).toEqual([
      'keep',
      'start',
    ]);
    expect(runner.sent[1]).toMatchObject({
      t: 'start',
      kind: 'spawn',
      command: 'make',
      args: [
        'build',
      ],
      cwd: '/work',
      env: {
        KEEP: 'yes',
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(runner.closed()).toBe(1);
  });

  it('fails the handle when the command exits non-zero', async () => {
    const runner = scriptedRunner(() => ({
      stdout: '',
      code: 2,
    }));
    const settled = await (
      await createRunnerSubprocessAdapter(runner.dial).spawn({
        command: 'make',
      })
    ).settled;
    expect(settled.status).toBe('failed');
    expect(settled.metadata?.error?.message).toBe('Subprocess exited with code 2');
  });

  it("carries a held process's stdout and exit code through open", async () => {
    const runner = scriptedRunner(() => ({
      stdout: 'hello',
      code: 0,
    }));
    const link = await createRunnerSubprocessAdapter(runner.dial).open({});
    const process = await link.spawn({
      command: 'greet',
    });
    expect(await new Response(process.readable).text()).toBe('hello');
    expect(await process.exited).toBe(0);
    await link.close();
  });

  it('refuses a process request with stdin: its frames carry no end of input', async () => {
    const runner = scriptedRunner(quiet);
    const refusal = await createRunnerSubprocessAdapter(runner.dial)
      .spawn({
        command: 'node',
        stdin: 'input',
      })
      .catch((e: unknown) => e);
    assert(isNoeticConfigError(refusal));
    expect(refusal.code).toBe('SUBPROCESS_CANNOT_END_INPUT');
    expect(runner.sent).toEqual([]);
  });

  it('refuses a step request: a runner has no Noetic runtime', async () => {
    const runner = scriptedRunner(quiet);
    const refusal = await createRunnerSubprocessAdapter(runner.dial)
      .spawn({
        kind: 'step',
        stepId: 'plan',
        serializedInput: null,
        executionId: 'e-1',
        overrides: {},
      })
      .catch((e: unknown) => e);
    assert(isNoeticConfigError(refusal));
    expect(refusal.code).toBe('SUBPROCESS_RUNS_NO_STEPS');
    expect(runner.sent).toEqual([]);
  });
});

describe('a link to a remote runner, aborted or let go', () => {
  it('stops the agent and hears it exit before it closes', async () => {
    const runner = manualRunner();
    const aborter = new AbortController();
    await launched(runner, aborter.signal);
    aborter.abort('interrupted');
    await tick();
    expect(runner.log).toEqual([
      'keep:stop',
      'start h2',
      'kill h2',
    ]);
    runner.reply({
      t: 'exit',
      id: 'h2',
      code: null,
    });
    await tick();
    expect(runner.log.slice(3)).toEqual([
      'closed',
    ]);
  });

  it.each([
    'interrupted',
    // No later host could reach an agent this one never heard had started.
    'lease_lost: another harness took the lease',
  ])('stops an agent that was still starting once the runner knows it: %s', async (reason) => {
    const runner = manualRunner();
    const aborter = new AbortController();
    const link = await createRunnerSubprocessAdapter(runner.dial).open({
      signal: aborter.signal,
    });
    const launching = link
      .launch({
        command: 'agent',
      })
      .catch((e: unknown) => e);
    aborter.abort(reason);
    runner.reply({
      t: 'started',
      id: 'h2',
    });
    expect(isAcpConnectError(await launching)).toBe(true);
    expect(runner.log).toEqual([
      'keep:keep',
      'start h2',
      'kill h2',
      'kill h2',
    ]);
    runner.reply({
      t: 'exit',
      id: 'h2',
      code: null,
    });
    await tick();
    expect(runner.log.at(-1)).toBe('closed');
  });

  it('leaves the agent alone when its host lets go, and stops what cannot outlive the link', async () => {
    const runner = manualRunner();
    const aborter = new AbortController();
    const { link, agent } = await launched(runner, aborter.signal);
    const serving = link.spawn({
      command: 'mcp-server',
    });
    runner.reply({
      t: 'started',
      id: 'h3',
    });
    await serving;
    aborter.abort('lease_lost: another harness took the lease');
    await tick();
    expect(runner.log.slice(2)).toEqual([
      'start h3',
      'kill h3',
    ]);
    runner.reply({
      t: 'exit',
      id: 'h3',
      code: 0,
    });
    assert(agent.detach);
    await agent.detach();
    await link.close();
    // Kept whatever the link's own policy says, and never killed.
    expect(runner.log.slice(4)).toEqual([
      'keep:keep',
      'closed',
    ]);
  });

  it('offers no detach for an agent nothing can reattach to', async () => {
    const runner = manualRunner();
    const link = await createRunnerSubprocessAdapter(runner.dial).open({});
    const launching = link.launch({
      command: 'agent',
    });
    runner.reply({
      t: 'started',
      id: 'h2',
    });
    expect((await launching).detach).toBeUndefined();
  });

  it('starts nothing over a link that opens after the abort', async () => {
    const runner = manualRunner();
    const dialling = Promise.withResolvers<FrameLink>();
    const aborter = new AbortController();
    const opening = createRunnerSubprocessAdapter(() => dialling.promise)
      .open({
        signal: aborter.signal,
      })
      .catch((e: unknown) => e);
    aborter.abort('interrupted');
    expect(isAcpConnectError(await opening)).toBe(true);
    dialling.resolve(await runner.dial());
    await tick();
    expect(runner.log).toEqual([
      'closed',
    ]);
  });

  it('does not dial once aborted', async () => {
    let dials = 0;
    const failure = await createRunnerSubprocessAdapter(async () => {
      dials += 1;
      return await manualRunner().dial();
    })
      .open({
        signal: AbortSignal.abort('interrupted'),
      })
      .catch((e: unknown) => e);
    expect(isAcpConnectError(failure)).toBe(true);
    expect(dials).toBe(0);
  });
});

describe('bridgeTarget', () => {
  const bridges = new Map([
    [
      '/mcp/abc',
      'http://127.0.0.1:4321',
    ],
  ]);

  it('forwards the checked path to the bridge origin', () => {
    expect(bridgeTarget(bridges, '/mcp/abc?x=1')?.href).toBe('http://127.0.0.1:4321/mcp/abc?x=1');
  });

  it('never leaves the bridge origin for a path that only parses to it', () => {
    for (const path of [
      '0/../mcp/abc',
      '1/../mcp/abc?x',
      'a:/mcp/abc',
      '//evil.example/mcp/abc',
    ]) {
      const target = bridgeTarget(bridges, path);
      assert(target);
      expect(target.origin).toBe('http://127.0.0.1:4321');
      expect(target.pathname).toBe('/mcp/abc');
    }
  });

  it('forwards nothing for a path no bridge serves', () => {
    expect(bridgeTarget(bridges, '/other')).toBeUndefined();
  });
});

describe('a turn that ends while it reattaches through a runner', () => {
  /** A channel that takes every frame and says nothing, not even that it closed. */
  function silentLink(): {
    link: FrameLink;
    closed(): number;
  } {
    let closed = 0;
    return {
      closed: () => closed,
      link: {
        send: () => undefined,
        onFrame: () => undefined,
        onClose: () => undefined,
        close: async () => {
          closed += 1;
        },
      },
    };
  }

  const HANDLE = {
    kind: 'kept',
    address: 'agent',
  };

  it('drops the channel and fails the attach at once', async () => {
    const { link, closed } = silentLink();
    const turn = new AbortController();
    const opened = await createRunnerSubprocessAdapter(async () => link).open({
      signal: turn.signal,
    });
    const attached = opened.attach?.(HANDLE);
    turn.abort('turn_cut');
    await expect(attached).rejects.toMatchObject({
      name: 'AcpConnectError',
      gone: false,
    });
    expect(closed()).toBe(1);
  });

  it.each([
    [
      'lets go of the agent when the host lost its lease',
      'lease_lost: another host took it',
      [
        'keep',
        'attach',
        'keep',
      ],
    ],
    [
      'has the agent stopped when the turn is aborted',
      'aborted',
      [
        'keep',
        'attach',
        'kill',
      ],
    ],
  ])(
    '%s, also when the runner is silent',
    async (_name, reason, sent) => {
      const { link, closed } = silentLink();
      const frames: string[] = [];
      const turn = new AbortController();
      const opened = await createRunnerSubprocessAdapter(async () => ({
        ...link,
        send: (frame) => {
          frames.push(HostFrameSchema.parse(frame).t);
        },
      })).open({
        signal: turn.signal,
        whenHostExits: 'stop',
      });
      const attached = opened.attach?.(HANDLE);
      turn.abort(reason);
      await expect(attached).rejects.toMatchObject({
        name: 'AcpConnectError',
        gone: false,
      });
      expect(frames).toEqual(sent);
      expect(closed()).toBe(1);
    },
    10e3,
  );

  it('leaves an agent it has reached, and the channel, to whoever holds the link', async () => {
    const { link, closed } = silentLink();
    const frames: string[] = [];
    let answer: (frame: unknown) => void = () => undefined;
    const turn = new AbortController();
    const opened = await createRunnerSubprocessAdapter(async () => ({
      ...link,
      onFrame: (listener) => {
        answer = listener;
      },
      send: (raw) => {
        const frame = HostFrameSchema.parse(raw);
        frames.push(frame.t);
        if (frame.t === 'attach') {
          answer({
            t: 'started',
            id: frame.id,
          });
        }
      },
    })).open({
      signal: turn.signal,
    });
    const transport = await opened.attach?.(HANDLE);
    assert(transport);
    turn.abort('turn_cut');
    expect(closed()).toBe(0);
    expect(frames).not.toContain('kill');
    // Its step was over: no host comes back for the agent.
    const closing = transport.close();
    expect(frames.at(-1)).toBe('kill');
    await closing;
    // The runner had its time to answer: closing the link does not wait for it again.
    const started = Date.now();
    await opened.close();
    expect(Date.now() - started).toBeLessThan(1e3);
    expect(frames.filter((frame) => frame === 'kill')).toHaveLength(1);
  }, 15e3);

  it('drops a channel that comes up after it ended', async () => {
    const { link, closed } = silentLink();
    const turn = new AbortController();
    const opened = await createRunnerSubprocessAdapter(async () => {
      turn.abort('turn_cut');
      return link;
    }).open({
      signal: turn.signal,
    });
    await expect(opened.attach?.(HANDLE)).rejects.toMatchObject({
      name: 'AcpConnectError',
    });
    expect(closed()).toBe(1);
  });
});

describe('a bridge request the agent waits on', () => {
  const bridges: Server[] = [];
  afterEach(() => {
    for (const bridge of bridges.splice(0)) {
      bridge.close();
      bridge.closeAllConnections();
    }
  });

  /** A bridge that never answers, and one request to it carried over a runner's link. */
  async function waiting(whenHostExits: AcpWhenHostExits = 'keep'): Promise<{
    runner: ReturnType<typeof manualRunner>;
    hungUp: () => boolean;
  }> {
    const asked = Promise.withResolvers<void>();
    let hungUp = false;
    const bridge = createServer((_req, res) => {
      res.on('close', () => {
        hungUp = true;
      });
      res.writeHead(200, {
        'content-type': 'text/event-stream',
      });
      res.write(': keepalive\n\n');
      asked.resolve();
    });
    bridges.push(bridge);
    await new Promise<void>((resolve) => bridge.listen(0, '127.0.0.1', resolve));
    const address = bridge.address();
    assert(address && typeof address !== 'string');
    const runner = manualRunner();
    const link = await createRunnerSubprocessAdapter(runner.dial).open({
      whenHostExits,
    });
    const reaching = link.reach({
      serverName: 'noetic',
      url: `http://127.0.0.1:${address.port}/mcp/abc`,
      headers: [],
    });
    runner.reply({
      t: 'reached',
      id: 'h2',
      url: 'http://127.0.0.1:1/mcp/abc',
    });
    await reaching;
    runner.reply({
      t: 'request',
      id: 'r1',
      method: 'POST',
      path: '/mcp/abc',
      headers: [],
      body: '',
    });
    await asked.promise;
    await Bun.sleep(50);
    return {
      runner,
      hungUp: () => hungUp,
    };
  }

  it('is closed at the bridge when the agent hangs up, which cancels its call', async () => {
    const { runner, hungUp } = await waiting();
    runner.reply({
      t: 'abort',
      id: 'r1',
    });
    await Bun.sleep(100);
    expect(hungUp()).toBe(true);
  });

  it('is closed when the link drops and the runner stops the agent with it', async () => {
    const { runner, hungUp } = await waiting('stop');
    runner.drop();
    await Bun.sleep(100);
    expect(hungUp()).toBe(true);
  });

  it('stays open when the link drops: the call is not cancelled, but the next host’s', async () => {
    const { runner, hungUp } = await waiting();
    runner.drop();
    await Bun.sleep(100);
    expect(hungUp()).toBe(false);
  });
});
