/** Hosts on one storage whose workflow is an open graph, and that note with whose options a path ran. */

import type { StorageAdapter } from '@noetic-tools/context';
import type { DecisionItem, ExecuteOptions, WorkflowDocument } from '@noetic-tools/types';
import { z } from 'zod';
import { tool } from '../../src/builders/tool-builder';
import { workflow } from '../../src/builders/workflow-step';
import { AgentHarness } from '../../src/harness/agent-harness';
import { isCleared } from '../harness/_stored-thread';
import { openDocument, parks, swapStorage, THREAD } from './_open-graph-fixtures';
import { gate } from './_path-fixtures';

const StateSchema = z.object({
  who: z.string(),
});

export const by = (who: string): ExecuteOptions => ({
  ...THREAD,
  resourceId: who,
  state: {
    who,
  },
});

/** Hosts on one storage, whose paths note whose state they ran with as `name:who`. */
export function board(storage: StorageAdapter = swapStorage(), document = openDocument()) {
  const log: string[] = [];
  const slow = gate();
  const open = (adapter: StorageAdapter = storage): AgentHarness =>
    new AgentHarness({
      name: 'board',
      params: {},
      agentGraph: workflow({
        id: 'flow',
        document,
        tools: [
          tool({
            name: 'begin',
            description: 'Starts work.',
            input: z.object({
              name: z.string(),
            }),
            output: z.string(),
            execute: async ({ name }, { ctx }) => {
              log.push(`${name}:${StateSchema.parse(ctx.state).who}`);
              if (name === 'slow') {
                await slow.promise;
              }
              if (name === 'bad') {
                throw new Error('bad');
              }
              return name;
            },
          }),
        ],
      }),
      turnOptions: () => by('host'),
      environment: {
        storage: {
          adapter,
          lease: {
            waitMs: 5e3,
          },
          park: {
            graceMs: 20,
            autoWake: false,
          },
        },
      },
    });
  return {
    storage,
    log,
    slow,
    open,
  };
}

/** The graph's turn is started by Alice, on a host that is gone once the graph waits. */
export async function parkedBoard(storage?: StorageAdapter, document?: WorkflowDocument) {
  const all = board(storage, document);
  const first = all.open();
  await first.execute('go', by('alice'));
  await parks(first);
  await first.close();
  return all;
}

/** The thread's turn stopped at a step that a later release changed: only a restart goes on. */
export async function makeStuck(storage: StorageAdapter): Promise<void> {
  const record = z
    .looseObject({
      turn: z.looseObject({}),
    })
    .parse(await storage.get('session:t'));
  const { parked: _parked, ...turn } = record.turn;
  await storage.set('session:t', {
    ...record,
    turn: {
      ...turn,
      stuck: {
        path: 'x',
        from: 'v1',
        to: 'v2',
      },
    },
  });
}

export const RESTART: DecisionItem = {
  type: 'noetic:decision',
  action: 'restart',
};

/** The storage without what `without` names. */
export const lacking = (...without: Array<'swapGuarded' | 'deleteIf'>): StorageAdapter => ({
  ...swapStorage(),
  ...Object.fromEntries(
    without.map((name) => [
      name,
      undefined,
    ]),
  ),
});

const GraphSchema = z.object({
  revision: z.number(),
  nonce: z.string(),
});

/** The record of the thread's one open graph. */
export async function graphOf(
  storage: StorageAdapter,
): Promise<z.infer<typeof GraphSchema> | undefined> {
  const key = (await storage.list('execution:')).find((name) => name.includes(':graph:'));
  return key === undefined ? undefined : GraphSchema.safeParse(await storage.get(key)).data;
}

/** The keys that the thread's open graphs keep records at, those of cleared ones left out. */
export async function graphKeys(storage: StorageAdapter): Promise<string[]> {
  const keys = (await storage.list('execution:')).filter((key) =>
    /:(graph|addition|dropped|gone|path):/.test(key),
  );
  const values = await Promise.all(keys.map((key) => storage.get(key)));
  return keys.filter((_key, index) => !isCleared(values[index]));
}
