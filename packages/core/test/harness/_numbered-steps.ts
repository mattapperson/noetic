/**
 * Turns whose code starts some steps with one id at once, always in the same order, and which an
 * earlier release left with each step done, cut off or waiting. What that release itself makes of
 * them on another host is what this one has to make of them.
 */

import type { ContextData, Step, StorageAdapter } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { z } from 'zod';
import type { invokeTool, runCode } from '../../src/builders/step-builders';
import type { tool } from '../../src/builders/tool-builder';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { THREAD } from './_worker';

/** What the tool of a step fails with. */
export const FAILURE = 'try again';

/** The release under test, or the earlier one. */
export interface Release {
  readonly AgentHarness: typeof AgentHarness;
  readonly invokeTool: typeof invokeTool;
  readonly runCode: typeof runCode;
  readonly tool: typeof tool;
}

export interface Turn {
  /** `asks`: a `durable` tool that needs approval. `plain`: one that leaves no record when cut off. */
  readonly tool: 'asks' | 'plain';
  /** What the earlier release left of each step: `d`one, `c`ut off or `w`aiting. */
  readonly left: string;
  /** Whether the steps are given the same input, and the tool the same arguments. */
  readonly isSameInput: boolean;
  readonly isSameArgs: boolean;
  /** The step whose tool fails once, by its number: the code runs it again, under the next number. */
  readonly fails?: number;
  /** Whether each is started by the code of a step of its own. */
  readonly isNested?: boolean;
}

/** How this release goes on with a turn, where that is another way than the turn began. */
export interface Again {
  /** The numbers of the steps in the order that the code starts them in now. */
  readonly order?: ReadonlyArray<number>;
  /** Whether the step that failed does so once more. */
  readonly failsAgain?: boolean;
}

export interface Outcome {
  /** The steps whose tool ran, by their number. */
  readonly ran: number[];
  /** What a person was asked: the reason and the arguments. */
  readonly asked: string[];
  /** Whose result each step was given, and which host's. */
  readonly end: string;
}

export const nameOf = ({ tool, left, isSameInput, isSameArgs, fails, isNested }: Turn): string =>
  [
    `${tool} ${left}`,
    `${isSameInput ? 'equal' : 'other'} input`,
    `${isSameArgs ? 'equal' : 'other'} arguments`,
    ...(fails === undefined
      ? []
      : [
          `${fails} failed`,
        ]),
    ...(isNested
      ? [
          'nested',
        ]
      : []),
  ].join(', ');

/** Every way to leave two or three steps, with one that failed before or each in a step of its own. */
export function unevenTurns(): Turn[] {
  return allTurns()
    .filter(({ tool, left }) => tool === 'asks' && (left.length === 2 || left.length === 3))
    .flatMap((turn) => [
      ...[
        ...turn.left,
      ].map((_left, fails) => ({
        ...turn,
        fails,
      })),
      {
        ...turn,
        isNested: true,
      },
    ]);
}

/** Every way to leave one to three steps, and some to leave thirteen. */
export function allTurns(): Turn[] {
  const ways = (letters: string): string[] => {
    const all = [
      ...letters,
    ];
    const two = all.flatMap((a) => all.map((b) => a + b));
    const three = two.flatMap((a) => all.map((b) => a + b));
    const many = [
      0,
      6,
      12,
    ].flatMap((at) => all.map((letter) => `${'d'.repeat(at)}${letter}${'d'.repeat(12 - at)}`));
    return [
      ...new Set([
        ...all,
        ...two,
        ...three,
        ...many,
      ]),
    ];
  };
  const both = [
    true,
    false,
  ];
  return [
    ...ways('dcw').map((left) => ({
      tool: 'asks' as const,
      left,
    })),
    ...ways('dc').map((left) => ({
      tool: 'plain' as const,
      left,
    })),
  ].flatMap((turn) =>
    both.flatMap((isSameInput) =>
      both.map((isSameArgs) => ({
        ...turn,
        isSameInput,
        isSameArgs,
      })),
    ),
  );
}

export function hostOf(
  { AgentHarness, invokeTool, runCode, tool }: Release,
  {
    turn,
    storage,
    execute,
    order,
    graceMs = 0,
  }: {
    turn: Turn;
    /** How long it stays live for an answer: the code that parks starts over, and so do the numbers. */
    graceMs?: number;
    order?: ReadonlyArray<number>;
    storage: StorageAdapter;
    execute: (at: number) => Promise<string>;
  },
): AgentHarness {
  type Started = Step<ContextData, string, string>;
  const step = (at: number): Started =>
    frameworkCast<Step<ContextData, string, string>>(
      invokeTool({
        id: 'pays',
        args: {
          order: turn.isSameArgs ? 0 : at,
        },
        tool: tool({
          name: 'pays',
          description: 'pays',
          input: z.object({
            order: z.number(),
          }),
          output: z.string(),
          ...(turn.tool === 'asks' && {
            durable: true,
            needsApproval: true,
          }),
          execute: () => execute(at),
        }),
      }),
    );
  const started = (at: number): Started =>
    turn.isNested
      ? runCode<ContextData, string, string>({
          id: 'holds',
          execute: (input, ctx) => ctx.harness.run(step(at), input, ctx),
        })
      : step(at);
  return new AgentHarness({
    name: 'numbered',
    params: {},
    agentGraph: runCode<ContextData, string, string>({
      id: 'code',
      execute: async (_input, ctx) => {
        const all: string[] = [];
        const runs = async (at: number): Promise<void> => {
          const input = turn.isSameInput ? 'go' : `go ${at}`;
          const run = (): Promise<string> => ctx.harness.run(started(at), input, ctx);
          all[at] = await run().catch((error: unknown) => {
            if (at !== turn.fails || !String(error).includes(FAILURE)) {
              throw error;
            }
            return run();
          });
        };
        await Promise.all(
          (
            order ??
            [
              ...turn.left,
            ].map((_left, at) => at)
          ).map(runs),
        );
        return all.join();
      },
    }),
    environment: {
      storage: {
        adapter: storage,
        park: {
          graceMs,
          autoWake: false,
        },
      },
    },
  });
}

/** Goes on with what is in `storage`: whatever is asked is allowed. */
export async function goesOn(
  release: Release,
  {
    turn,
    storage,
    again: { order, failsAgain = false } = {},
  }: {
    turn: Turn;
    storage: StorageAdapter;
    again?: Again;
  },
): Promise<Outcome> {
  let hasFailed = !failsAgain;
  const ran: number[] = [];
  const asked: string[] = [];
  const host = hostOf(release, {
    turn,
    storage,
    order,
    execute: async (at) => {
      if (at === turn.fails && !hasFailed) {
        hasFailed = true;
        throw new Error(FAILURE);
      }
      ran.push(at);
      return `later ${at}`;
    },
  });
  await host.execute('go', {
    ...THREAD,
    messageId: 'm-1',
  });
  let end: string | undefined;
  host.getAgentResponse(THREAD).then(
    ({ text }) => {
      end = text;
    },
    (error: unknown) => {
      end = String(error);
    },
  );
  const last = Date.now() + 3e3;
  while (end === undefined && Date.now() < last) {
    for (const { callId, questionId, argsHash, reason, args } of await host.pending(THREAD)) {
      asked.push(`${reason} ${JSON.stringify(args)}`);
      await host.execute(
        {
          type: 'noetic:decision',
          callId,
          questionId,
          argsHash,
          action: 'allow',
        },
        THREAD,
      );
    }
    await Bun.sleep(1);
  }
  await host.close();
  return {
    ran: ran.sort((a, b) => a - b),
    asked: asked.sort(),
    end: end ?? 'never',
  };
}
