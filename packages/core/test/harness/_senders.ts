/** A thread that several people write to, each with a tool and notes of their own. */

import assert from 'node:assert';
import type {
  ContextData,
  ExecuteOptions,
  HeldCall,
  Step,
  StorageAdapter,
  Tool,
} from '@noetic-tools/types';
import { SteeringAction } from '@noetic-tools/types';
import { z } from 'zod';
import { callModel } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import type { AgentHarnessOpts } from '../../src/harness/harness-options';
import type { FakeOpenRouter } from '../_helpers';
import { makeLayer, sleep, startFakeOpenRouter } from '../_helpers';
import type { Storage } from './_worker';
import { storageOf, THREAD } from './_worker';

//#region Fixtures

export const RECORD = 'session:t';

/** What a turn began with, as its model was asked the first time. */
interface Ran {
  readonly messageIds: ReadonlyArray<string>;
  /** On record. Undefined without storage. */
  readonly startedBy?: string;
  readonly resourceId: string | undefined;
  readonly tools: ReadonlyArray<string>;
  /** The key of the resource-scoped layer: whose notes the turn reads and writes. */
  readonly notes: string | undefined;
}

export const RecordSchema = z.looseObject({
  turn: z
    .looseObject({
      startedBy: z.string().optional(),
      messageIds: z.array(z.string()),
      parked: z.unknown().optional(),
    })
    .optional(),
  steers: z
    .array(
      z.looseObject({
        id: z.string(),
      }),
    )
    .optional(),
});

export const LeaseSchema = z.looseObject({
  heldUntil: z.number().optional(),
});

const StartedSchema = z.object({
  messageIds: z.array(z.string()),
});

const EntrySchema = z.union([
  z
    .object({
      type: z.literal('function_call'),
      name: z.string(),
    })
    .transform(({ name }) => `calls ${name}`),
  z
    .object({
      type: z.literal('function_call_output'),
      output: z.string(),
    })
    .transform(({ output }) => `=> ${output}`),
  z
    .object({
      role: z.string(),
      content: z.union([
        z.string(),
        z
          .array(
            z.object({
              text: z.string(),
            }),
          )
          .transform((parts) => parts.map(({ text }) => text).join('')),
      ]),
    })
    .transform(({ role, content }) => `${role}: ${content}`),
]);

export const told = (input: ReadonlyArray<unknown>): string[] =>
  input.map((entry) => EntrySchema.parse(entry));

const callOf = (name: string): unknown[] => [
  {
    type: 'function_call',
    id: `fc_${name}`,
    call_id: `call_${name}`,
    name,
    arguments: '{}',
    status: 'completed',
  },
];

const servers: FakeOpenRouter[] = [];
export const harnesses: AgentHarness[] = [];
/** Close every host and model server that a test opened. */
export async function closeAll(): Promise<void> {
  await Promise.all(harnesses.splice(0).map((harness) => harness.close()));
  for (const server of servers.splice(0)) {
    server.stop();
  }
}

export type Flow = Step<ContextData, string, string>;

/** A thread on one storage. Each person has a tool of their own. */
export class World {
  readonly storage: StorageAdapter | undefined;
  readonly server: FakeOpenRouter;
  /** The turns, in the order they ran. */
  readonly ran: Ran[] = [];
  /** The tools that ran, each time. */
  readonly calls: string[] = [];
  /** The model does not answer a turn whose last message is this one until `release`. */
  held: string | undefined;
  #gate = Promise.withResolvers<void>();
  readonly #seen = new Set<string>();
  #now?: Pick<Ran, 'startedBy' | 'resourceId'>;
  #messageIds: ReadonlyArray<string> = [];
  #notes: string | undefined;

  constructor(kind: Storage) {
    this.storage = storageOf(kind);
    this.server = startFakeOpenRouter(async (input) => {
      this.#asked();
      const lines = told(input);
      const at = lines.findLastIndex((line) => line.startsWith('user: '));
      const last = lines[at]?.slice('user: '.length) ?? '';
      const hasResult = lines.slice(at).some((line) => line.startsWith('=> '));
      if (last.startsWith('asks') && !hasResult) {
        return callOf('approved');
      }
      if (last.startsWith('works') && !hasResult) {
        return callOf('alice_tool');
      }
      if (last.startsWith('more') && !hasResult) {
        return callOf('more_tool');
      }
      if (last === this.held) {
        await this.#gate.promise;
      }
      return [
        {
          type: 'message',
          id: `msg_${this.server.rounds.length}`,
          role: 'assistant',
          status: 'completed',
          content: [
            {
              type: 'output_text',
              text: `re ${last}`,
              annotations: [],
            },
          ],
        },
      ];
    });
    servers.push(this.server);
  }

  /** The first time that the model is asked in a turn, the turn is `ran`. */
  #asked(): void {
    if (!this.#now) {
      return;
    }
    this.ran.push({
      ...this.#now,
      messageIds: this.#messageIds,
      tools: (this.server.rounds.at(-1)?.tools ?? []).filter((name) => name !== 'approved'),
      notes: this.#notes,
    });
    this.#now = undefined;
  }

  release(): void {
    this.held = undefined;
    this.#gate.resolve();
    this.#gate = Promise.withResolvers();
  }

  async record(): Promise<z.infer<typeof RecordSchema>> {
    return RecordSchema.parse((await this.storage?.get(RECORD)) ?? {});
  }

  tool(name: string, needsApproval = false): Tool {
    return tool({
      name,
      description: name,
      input: z.object({}),
      output: z.string(),
      needsApproval,
      execute: async () => {
        this.calls.push(name);
        return `${name} done`;
      },
    });
  }

  /** A host. `adapter` is the storage as it sees it. */
  open(
    adapter = this.storage,
    flowOf: (agent: Flow) => Flow = (agent) => agent,
    turnOptions?: AgentHarnessOpts['turnOptions'],
  ): AgentHarness {
    const harness = new AgentHarness({
      name: 'senders',
      params: {},
      turnOptions,
      agentGraph: flowOf(
        callModel<ContextData, string, string>({
          id: 'agent',
          model: 'test/model',
          instructions: async ({ id, resourceId }) => {
            if (!this.#seen.has(id)) {
              this.#seen.add(id);
              const { turn } = await this.record();
              this.#now = {
                resourceId,
                startedBy: turn && (turn.startedBy ?? turn.messageIds[0]),
              };
            }
            return undefined;
          },
        }),
      ),
      tools: [
        this.tool('approved', true),
      ],
      contextLayers: [
        makeLayer('notes', {
          scope: 'resource',
          hooks: {
            init: async ({ scopeKey }) => ({
              state: scopeKey,
            }),
            recall: async ({ state }) => {
              this.#notes = z.string().parse(state);
              return null;
            },
          },
        }),
      ],
      callModelDefaults: {
        provider: 'openrouter',
        apiKey: 'sk-test',
        baseUrl: this.server.baseUrl,
      },
      approveToolCall: () => ({
        action: SteeringAction.Hold,
      }),
      ...(adapter && {
        environment: {
          storage: {
            adapter,
            park: {
              graceMs: 0,
            },
          },
        },
      }),
    });
    harnesses.push(harness);
    const follow = async (): Promise<void> => {
      for await (const { type, data } of harness.getFullStream(THREAD)) {
        if (type.endsWith(':turn_started')) {
          this.#messageIds = StartedSchema.parse(data).messageIds;
        }
      }
    };
    void follow();
    return harness;
  }

  send(
    harness: AgentHarness,
    who: string | undefined,
    messageId: string,
    options?: ExecuteOptions,
  ): Promise<void> {
    return harness.execute(messageId, {
      ...THREAD,
      ...(who && {
        resourceId: who,
      }),
      messageId,
      tools: [
        this.tool(`${who ?? 'nobody'}_tool`),
      ],
      ...options,
    });
  }

  /** How the turns that `harness` tells of start and end, from now on. */
  follow(harness: AgentHarness): string[] {
    const lines: string[] = [];
    const read = async (): Promise<void> => {
      for await (const { type, data } of harness.getFullStream(THREAD)) {
        const [, end] = /:turn_(started|completed|aborted)$/.exec(type) ?? [];
        if (end) {
          lines.push(
            end === 'started' ? `started ${StartedSchema.parse(data).messageIds.join()}` : end,
          );
        }
      }
    };
    void read();
    return lines;
  }

  /** The executions that asked the model, in the order they first did. */
  executions(): string[] {
    return [
      ...this.#seen,
    ];
  }

  /** The turns, each as whose it was and what it had. */
  turns(): string[] {
    return this.ran.map(({ resourceId, messageIds }) => `${resourceId}: ${messageIds.join()}`);
  }
}
//#endregion

/** A turn that `who` has alone. */
export const turnOf = (who: string, ...messageIds: ReadonlyArray<string>): string =>
  `${who}: ${messageIds.join()}`;

export async function sees(isSo: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let tries = 0; !(await isSo()); tries += 1) {
    assert(tries < 1e3, `never: ${what}`);
    await sleep(2);
  }
}

/** Carol's turn runs until `release`, with these sent behind it. */
export async function behindCarol(world: World, harness: AgentHarness): Promise<void> {
  world.held = 'carol-1';
  await world.send(harness, 'carol', 'carol-1');
  await sees(() => world.ran.length === 1, 'her turn asks the model');
}

export const allow = ({ callId, argsHash }: HeldCall) =>
  ({
    type: 'noetic:decision',
    callId,
    argsHash,
    action: 'allow',
  }) as const;

//#endregion

/** A host of `world` that never hears from storage again once it `dies`. */
export function mortal(
  world: World,
  flowOf?: Parameters<World['open']>[1],
): {
  harness: AgentHarness;
  die: () => void;
} {
  const { storage } = world;
  assert(storage);
  let isDead = false;
  const harness = world.open(
    new Proxy(storage, {
      get: (target, key) =>
        isDead ? () => new Promise(() => undefined) : Reflect.get(target, key),
    }),
    flowOf,
  );
  return {
    harness,
    die: () => {
      isDead = true;
      harnesses.splice(harnesses.indexOf(harness), 1);
    },
  };
}

/** Alice's turn asks for her tool, whose result is on record as its host dies. */
export async function cutTurn(
  world: World,
  flowOf?: Parameters<World['open']>[1],
  messageId = 'works',
): Promise<void> {
  const { harness, die } = mortal(world, flowOf);
  const asked = world.server.rounds.length;
  world.held = messageId;
  await world.send(harness, 'alice', messageId);
  await sees(() => world.server.rounds.length === asked + 2, 'the model has the result');
  die();
  world.release();
}
