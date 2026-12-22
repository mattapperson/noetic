/**
 * Runs one scenario of a message sent while its thread is being forgotten, and prints
 * what came of it as JSON. `forget-waiters.test.ts` runs it as a process of its own:
 * a waiter that spins stops the event loop, and only a kill from outside ends that.
 */

import type { AcpAgent, AcpSession, ContextData, Item, StorageAdapter } from '@noetic-tools/types';
import { isNoeticConfigError, isNoeticError } from '@noetic-tools/types';
import { runCode, step } from '../../src/builders/step-builders';
import { AgentHarness } from '../../src/harness/agent-harness';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';

const THREAD = {
  threadId: 't',
};

const PROMPT = 'go';

/** The forget has begun, and waits for something slow. */
const underWay = Promise.withResolvers<void>();
let refusesDeletes = false;

const memory = createInMemoryStorage({
  swap: true,
});
const storage: StorageAdapter = {
  ...memory,
  delete: async (key) => {
    if (refusesDeletes) {
      underWay.resolve();
      await Bun.sleep(30);
      throw new Error('storage is down');
    }
    await memory.delete(key);
  },
};

function sessionOf(sessionId: string): AcpSession {
  return {
    sessionId,
    fingerprint: 'same',
    availableCommands: [],
    prompt: async () => ({
      stopReason: 'end_turn',
      items: [],
      text: 'done',
    }),
    cancel: async () => {},
    setMode: async () => {},
    setModel: async () => {},
  };
}

/** An agent whose connection takes real time to close, as a process does. */
const agent: AcpAgent = {
  specificationVersion: 'acp-v1',
  agentId: 'slow-to-close',
  connect: async () => ({
    agentCapabilities: {},
    authMethods: [],
    protocolVersion: 1,
    fingerprintFor: () => 'same',
    authenticate: async () => {},
    newSession: async () => sessionOf(crypto.randomUUID()),
    loadSession: async ({ sessionId }) => sessionOf(sessionId),
    close: async () => {
      underWay.resolve();
      await Bun.sleep(30);
    },
  }),
};

const code = step.acpAgent<ContextData, string, string>({
  id: 'code',
  // A forget closes the sessions kept for the thread's named contexts.
  context: 'coding',
  agent,
  prompt: () => PROMPT,
  session: {
    reuse: 'main',
    keepAlive: 'harness',
  },
});

function textOf(item: Item): string {
  return item.type === 'message'
    ? item.content.map((part) => ('text' in part ? part.text : '')).join('')
    : '';
}

/** What each turn saw of its thread's conversation. */
const turns: string[][] = [];
const harness = new AgentHarness({
  name: 'forgetful',
  params: {},
  environment: {
    storage: {
      adapter: storage,
    },
  },
  agentGraph: runCode<ContextData, string, string>({
    id: 'turn',
    execute: async (_input, ctx) => {
      turns.push(ctx.itemLog.items.map(textOf).filter((text) => text !== '' && text !== PROMPT));
      return ctx.harness.run(code, PROMPT, ctx);
    },
  }),
});

function outcomeOf(work: Promise<unknown>): Promise<string> {
  return work.then(
    () => 'ok',
    (error: unknown) => {
      if (isNoeticConfigError(error)) {
        return error.code;
      }
      return isNoeticError(error) ? error.noeticError.kind : String(error);
    },
  );
}

await harness.execute('old', THREAD);
await harness.waitForIdle();
turns.length = 0;

const scenario = process.argv[2];
refusesDeletes = scenario === 'fails';
const forgotten = outcomeOf(harness.forget(THREAD));
await Promise.race([
  underWay.promise,
  forgotten.then(() => {
    throw new Error('the forget waited for nothing');
  }),
]);
const again = scenario === 'overlap' ? await outcomeOf(harness.forget(THREAD)) : undefined;
const messages = [
  'one',
  'two',
  'three',
];
const waiting = messages.map((input) => outcomeOf(harness.execute(input, THREAD)));
const outcome = await forgotten;
refusesDeletes = false;
const sent = await Promise.all(waiting);
await harness.getAgentResponse(THREAD);
console.log(
  JSON.stringify({
    forgotten: outcome,
    again,
    sent,
    last: turns.at(-1),
  }),
);
process.exit(0);
