import { expect, it } from 'bun:test';
import assert from 'node:assert';
import type { ConnectionProvider } from '@noetic-tools/types';
import { z } from 'zod';
import {
  AgentHarness,
  callModel,
  createInMemoryStorage,
  defineSource,
  inParallel,
  runCode,
  step,
} from '../../src';
import { ConnectionGate } from '../../src/harness/connection-gate';
import { harnessInternal } from '../../src/util/harness-internals';
import { assistantMessage } from '../_helpers';

//#region Helpers

function silentProvider(name: string): ConnectionProvider {
  return {
    name,
    connect: async () => [],
  };
}

/** Reads one property, or undefined when its getter throws. */
function read(target: object, key: PropertyKey): unknown {
  try {
    return Reflect.get(target, key);
  } catch {
    return undefined;
  }
}

/** The values one object leads to: properties, getters, and the entries of maps and sets. */
function* stepsFrom(target: object): Generator<
  [
    string,
    unknown,
  ]
> {
  if (target instanceof Map) {
    for (const [key, value] of target) {
      yield [
        '<key>',
        key,
      ];
      yield [
        `<${String(key)}>`,
        value,
      ];
    }
  }
  if (target instanceof Set) {
    for (const value of target) {
      yield [
        '<member>',
        value,
      ];
    }
  }
  const seen = new Set<PropertyKey>();
  for (
    let level: object | null = target;
    level && level !== Object.prototype;
    level = Object.getPrototypeOf(level)
  ) {
    for (const key of Reflect.ownKeys(level)) {
      if (!seen.has(key)) {
        seen.add(key);
        yield [
          String(key),
          read(target, key),
        ];
      }
    }
  }
}

/** Functions that would hand out a connection, or drive one around the gates, when called. */
const CONNECTION_FUNCTIONS = new Set([
  'connections',
  'connectionRegistry',
  'gate',
  'getOrCreateSession',
  'listen',
  'listenRaw',
  'registry',
  'requireSession',
  'secrets',
  'storedTurnOptions',
  'taskState',
  'taskStatus',
  'turnOptionsFor',
]);

/** Every path from `root` to a value `isSecret` picks, or to a function that hands one out. */
function pathsTo(root: object, isSecret: (value: unknown) => boolean): string[] {
  const found: string[] = [];
  const seen = new Set<object>([
    root,
  ]);
  const queue: Array<{
    path: string;
    target: object;
  }> = [
    {
      path: 'root',
      target: root,
    },
  ];
  for (let next = queue.shift(); next; next = queue.shift()) {
    for (const [key, value] of stepsFrom(next.target)) {
      if ((typeof value !== 'object' || value === null) && typeof value !== 'function') {
        continue;
      }
      const path = `${next.path}.${key}`;
      if (isSecret(value) || (typeof value === 'function' && CONNECTION_FUNCTIONS.has(key))) {
        found.push(path);
        continue;
      }
      // Not into functions: a class's bare prototype breaks when its getters run on it.
      if (typeof value === 'object' && !seen.has(value)) {
        seen.add(value);
        queue.push({
          path,
          target: value,
        });
      }
    }
  }
  return found;
}

//#endregion

it('nothing reachable from ctx or ctx.harness leads to a connection or the secret resolver', async () => {
  const secrets = {
    resolve: async (): Promise<string> => 'hunter2',
  };
  const onHarness = silentProvider('app');
  const onTurn = silentProvider('turn');
  const onStep = silentProvider('step');
  const onQueued = silentProvider('queued');
  const inbox = defineSource({
    events: {
      reply: z.object({}),
    },
    start: async () => {},
  });
  const secretValues = new Set<unknown>([
    secrets,
    secrets.resolve,
    onHarness,
    onTurn,
    onStep,
    onQueued,
    inbox,
  ]);
  const leaks = (root: object): string[] =>
    pathsTo(root, (value) => secretValues.has(value) || value instanceof ConnectionGate);
  let whileRunning: string[] | undefined;
  const look = runCode({
    id: 'look',
    execute: async (input: string, ctx) => {
      if (input === 'queued') {
        return input;
      }
      secretValues.add(harnessInternal(ctx.harness, 'connectionRegistry'));
      await harness.execute('queued', {
        threadId: 't',
        connections: {
          queued: onQueued,
        },
      });
      whileRunning = [
        ...leaks(ctx),
        ...leaks(ctx.harness),
      ];
      await ctx.harness.run(
        step.wait({
          id: 'wait',
          connection: 'inbox',
          event: 'reply',
          timeoutMs: 6e4,
        }),
        undefined,
        ctx,
      );
      return input;
    },
  });
  const harness = new AgentHarness({
    name: 'sealed',
    params: {},
    turnOptions: () => ({}),
    connections: {
      app: onHarness,
      inbox,
    },
    environment: {
      secrets,
      storage: {
        adapter: createInMemoryStorage({
          swap: true,
        }),
        park: {
          graceMs: 0,
        },
      },
    },
    agentGraph: inParallel({
      id: 'both',
      mode: 'all',
      concurrency: 1,
      paths: [
        callModel({
          id: 'ask',
          model: 'test/model',
          tools: [
            onStep,
          ],
        }),
        look,
      ],
      merge: (texts: string[]) => texts.join(),
    }),
    _testCallModel: async () => ({
      items: [
        assistantMessage('hi'),
      ],
      usage: {
        inputTokens: 1,
        outputTokens: 1,
      },
    }),
  });
  await harness.execute('go', {
    threadId: 't',
    connections: {
      turn: onTurn,
    },
  });
  const response = await harness.getAgentResponse({
    threadId: 't',
  });
  assert(response.parked);
  const whileParked = leaks(harness);
  await harness.close();
  expect(whileRunning).toEqual([]);
  expect(whileParked).toEqual([]);
});
