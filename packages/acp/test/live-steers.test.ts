/**
 * Live, opt-in: a message sent to a thread while the real Codex bridge runs its
 * ACP step. One sent in time joins the running turn. One that reaches Codex
 * after its turn ended must run once, as the thread's next turn. Codex's
 * current bridge says no turn is running; 2.2.2 starts one nobody asked for,
 * which must be cancelled and stopped first.
 *
 * The late case holds Codex's answer to `session/prompt` on its way to the host
 * until the message has been sent, so the host still believes the turn runs.
 *
 * Runs real model turns. Needs the Codex CLI logged in and network access:
 *   ACP_LIVE_AGENT=1 bun test test/live-steers.test.ts
 */

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  AcpSessionPolicy,
  AcpTransport,
  ContextData,
  Item,
  SubprocessAdapter,
} from '@noetic-tools/core';
import { AgentHarness, step } from '@noetic-tools/core';
import { z } from 'zod';
import { createLocalSubprocessAdapter } from '../../platform-node/src/local-subprocess-adapter';
import { codex } from '../src/agents';

const LIVE = process.env.ACP_LIVE_AGENT === '1' && process.platform !== 'win32';
const THREAD = 'live';
const BRIDGE = '@agentclientprotocol/codex-acp';
/** The last release read that starts a turn for a late message. */
const STARTS_TURNS = '2.2.2';
/** Long enough that a turn started for it is still writing when it is cancelled. */
const LATE = 'Write a 400-word story about a whale. End it with the word KUMQUAT.';

//#region The wire

const FrameSchema = z.object({
  id: z
    .union([
      z.string(),
      z.number(),
    ])
    .optional(),
  method: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});

const OutcomeSchema = z.object({
  outcome: z.string(),
});

interface Seen {
  dir: 'host' | 'agent';
  /** The request's own method, on an answer to it too. */
  method: string;
  isAnswer: boolean;
  frame: z.infer<typeof FrameSchema>;
}

interface Wire {
  seen: Seen[];
  adapter: SubprocessAdapter;
}

/** Splits a byte stream into its JSON lines, passing each on once `onLine` settles. */
function lines(
  onLine: (line: string) => Promise<void> | void,
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let rest = '';
  return new TransformStream({
    async transform(chunk, controller) {
      const parts = (
        rest +
        decoder.decode(chunk, {
          stream: true,
        })
      ).split('\n');
      rest = parts.pop() ?? '';
      for (const line of parts) {
        await onLine(line);
        controller.enqueue(encoder.encode(`${line}\n`));
      }
    },
  });
}

/**
 * The local adapter, its agent's frames recorded; `beforeAnswer` holds an answer
 * back, and `version` picks the bridge's release in place of the latest.
 */
function tapped(
  beforeAnswer: (seen: Seen) => Promise<void> | void = () => undefined,
  version?: string,
): Wire {
  const local = createLocalSubprocessAdapter();
  const { open } = local;
  assert(open);
  const seen: Seen[] = [];
  const asked = new Map<string, string>();
  const note = async (dir: Seen['dir'], line: string) => {
    if (!line.trim()) {
      return;
    }
    const frame = FrameSchema.parse(JSON.parse(line));
    const isAnswer = frame.method === undefined;
    if (!isAnswer && frame.id !== undefined) {
      asked.set(`${dir}:${frame.id}`, frame.method ?? '');
    }
    const asker = dir === 'host' ? 'agent' : 'host';
    const entry: Seen = {
      dir,
      method: frame.method ?? asked.get(`${asker}:${frame.id}`) ?? '?',
      isAnswer,
      frame,
    };
    seen.push(entry);
    if (isAnswer && dir === 'agent') {
      await beforeAnswer(entry);
    }
  };
  const tap = (transport: AcpTransport): AcpTransport => {
    const toAgent = lines((line) => note('host', line));
    void toAgent.readable.pipeTo(transport.writable).catch(() => undefined);
    return {
      readable: transport.readable.pipeThrough(lines((line) => note('agent', line))),
      writable: toAgent.writable,
      close: () => transport.close(),
    };
  };
  return {
    seen,
    adapter: {
      ...local,
      // Without it `keepAlive: 'harness'` keeps Codex's session for the next turn.
      activity: undefined,
      subscribe: undefined,
      open: async (options) => {
        const link = await open(options);
        return {
          reach: (bridge) => link.reach(bridge),
          launch: async (command) =>
            tap(
              await link.launch({
                ...command,
                args: command.args?.map((arg) =>
                  version && arg === BRIDGE ? `${BRIDGE}@${version}` : arg,
                ),
              }),
            ),
          spawn: link.spawn,
          close: () => link.close(),
        };
      },
    },
  };
}

function isUpdate({ method, frame }: Seen, kind: string): boolean {
  const update = z
    .object({
      sessionUpdate: z.string(),
    })
    .safeParse(frame.params?.update);
  return method === 'session/update' && update.success && update.data.sessionUpdate === kind;
}

/** What the wire showed, streamed text shortened to a count. */
function summary(seen: Seen[]): string[] {
  const out: string[] = [];
  let chunks = 0;
  const flush = () => {
    if (chunks > 0) {
      out.push(`agent: ${chunks} text chunks`);
    }
    chunks = 0;
  };
  for (const entry of seen) {
    if (isUpdate(entry, 'agent_message_chunk')) {
      chunks += 1;
      continue;
    }
    const isStatus = JSON.stringify(entry.frame).includes('threadStatus');
    if (entry.method === 'session/update' && !isStatus) {
      continue;
    }
    flush();
    const body = entry.isAnswer ? (entry.frame.result ?? entry.frame.error) : entry.frame.params;
    out.push(
      `${entry.dir}: ${entry.method}${entry.isAnswer ? ' answer' : ''} ${JSON.stringify(body)?.slice(0, 260)}`,
    );
  }
  flush();
  return out;
}

//#endregion

//#region The harness

interface Run {
  harness: AgentHarness;
  events: string[];
  cwd: string;
}

/** What the turn is for: the newest message of the thread. */
function lastMessage(items: ReadonlyArray<Item>): string {
  const newest = items.findLast((item) => item.type === 'message' && item.role === 'user');
  assert(newest?.type === 'message');
  return newest.content.map((part) => (part.type === 'input_text' ? part.text : '')).join('');
}

function harnessOn(wire: Wire, session?: AcpSessionPolicy): Run {
  const cwd = mkdtempSync(path.join(tmpdir(), 'noetic-live-steers-'));
  const harness = new AgentHarness({
    name: 'live-steers',
    params: {},
    agentGraph: step.acpAgent<ContextData, string, string>({
      id: 'code',
      agent: codex(),
      prompt: (ctx) => lastMessage(ctx.itemLog.items),
      cwd,
      session,
    }),
    environment: {
      subprocess: wire.adapter,
    },
  });
  const events: string[] = [];
  const read = async () => {
    for await (const event of harness.getFullStream({
      threadId: THREAD,
    })) {
      if (event.source === 'framework') {
        events.push(`${event.type} ${JSON.stringify(event.data)}`);
      }
    }
  };
  void read();
  return {
    harness,
    events,
    cwd,
  };
}

async function end({ harness, cwd }: Run): Promise<void> {
  await harness.close();
  rmSync(cwd, {
    recursive: true,
    force: true,
  });
}

async function until(done: () => boolean, ms = 12e4): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done() && Date.now() < deadline) {
    await Bun.sleep(5);
  }
  assert(done(), 'timed out');
}

const count = (seen: Seen[], method: string, isAnswer = false) =>
  seen.filter((entry) => entry.method === method && entry.isAnswer === isAnswer).length;

function steer(harness: AgentHarness, text: string): Promise<unknown> {
  return harness.execute(text, {
    threadId: THREAD,
    messageId: 'steer',
    deliveryMode: 'between-rounds',
  });
}

//#endregion

describe.skipIf(!LIVE)('live: a message for a running Codex step', () => {
  it('joins the turn when it arrives in time', async () => {
    const wire = tapped();
    const run = harnessOn(wire);
    try {
      await run.harness.execute(
        'Run the shell command `sleep 8`, then say which fruit you were told about, or NONE.',
        {
          threadId: THREAD,
        },
      );
      await until(() => wire.seen.some((entry) => isUpdate(entry, 'tool_call')));
      await steer(run.harness, 'The fruit is KUMQUAT.');
      const { text } = await run.harness.getAgentResponse({
        threadId: THREAD,
      });
      expect(text).toContain('KUMQUAT');
      expect(count(wire.seen, 'session/prompt')).toBe(1);
      expect(run.events.filter((event) => event.includes('inbox_injected'))).toHaveLength(1);
    } finally {
      console.log(summary(wire.seen).join('\n'));
      await end(run);
    }
  }, 24e4);

  const policies: Array<
    [
      string,
      AcpSessionPolicy | undefined,
    ]
  > = [
    [
      'in the same Codex session',
      {
        reuse: 'codex',
        keepAlive: 'harness',
      },
    ],
    [
      'in a new Codex session',
      undefined,
    ],
  ];
  const late = policies.flatMap(([where, session]) =>
    [
      undefined,
      STARTS_TURNS,
    ].map((version) => ({
      where,
      session,
      version,
    })),
  );
  for (const { where, session, version } of late) {
    it(`runs once as the next turn, ${where}, when it arrives late (bridge ${version ?? 'latest'})`, async () => {
      let run: Run | undefined;
      let isHeld = false;
      const wire = tapped(async ({ method }) => {
        if (method !== 'session/prompt' || isHeld || !run) {
          return;
        }
        isHeld = true;
        await steer(run.harness, LATE);
        await until(() => count(wire.seen, '_session/steering') === 1);
      }, version);
      run = harnessOn(wire, session);
      try {
        await run.harness.execute('Reply with exactly the word FIRST.', {
          threadId: THREAD,
        });
        const { events } = run;
        const isAborted = () => events.some((event) => event.includes('turn_aborted'));
        await until(() => isAborted() || count(wire.seen, 'session/prompt', true) === 2, 18e4);
        expect(isAborted()).toBe(false);
        const { text } = await run.harness.getAgentResponse({
          threadId: THREAD,
        });
        await Bun.sleep(2e3);

        const { seen } = wire;
        const at = (method: string, isAnswer: boolean, nth = 0) =>
          seen.indexOf(
            seen.filter((entry) => entry.method === method && entry.isAnswer === isAnswer)[nth] ??
              seen[-1],
          );
        const steered = at('_session/steering', true);
        const prompted = at('session/prompt', false, 1);
        const { outcome } = OutcomeSchema.parse(seen[steered]?.frame.result);
        expect(prompted).toBeGreaterThan(steered);
        if (version === STARTS_TURNS) {
          expect(outcome).toBe('startedNewTurn');
        }
        if (outcome === 'startedNewTurn') {
          // Cancelled, and stopped, before the message runs as a prompt.
          const cancelled = at('session/cancel', false);
          expect(cancelled).toBeGreaterThan(steered);
          expect(prompted).toBeGreaterThan(cancelled);
          const status = seen
            .slice(0, prompted)
            .findLast((entry) => JSON.stringify(entry.frame).includes('threadStatus'));
          expect(JSON.stringify(status?.frame)).toContain('"idle"');
        } else {
          expect(outcome).toBe('promptRequired');
          expect(count(seen, 'session/cancel')).toBe(0);
        }
        expect(count(seen, 'session/prompt')).toBe(2);
        expect(count(seen, '_session/steering')).toBe(1);
        expect(JSON.stringify(seen[prompted]?.frame.params)).toContain('KUMQUAT');
        // The answer is the whole story, once, with nothing of the cancelled turn.
        expect(text.match(/KUMQUAT/g)).toHaveLength(1);
        expect(text).not.toContain('FIRST');
        expect(run.events.filter((event) => event.includes('steer_not_taken'))).toHaveLength(1);
        expect(run.events.filter((event) => event.includes('inbox_injected'))).toHaveLength(0);
      } finally {
        console.log(summary(wire.seen).join('\n'));
        console.log(run.events.filter((event) => /steer|inbox|turn/.test(event)).join('\n'));
        await end(run);
      }
    }, 3e5);
  }
});
