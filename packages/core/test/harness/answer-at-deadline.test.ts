/**
 * An answer that comes as the deadline of its call passes (spec 08 § Held tool calls): the call is
 * settled by it, or its sender is told that it came too late.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { DecisionItem, StorageAdapter } from '@noetic-tools/types';
import { isNoeticError } from '@noetic-tools/types';
import { hold } from '../../src/builders/tool-builder';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { heldArgsHash, holdAndWait } from '../../src/runtime/held-calls';
import {
  allow,
  as,
  ignore,
  STORAGES,
  stopServers,
  THREAD,
  toldOf,
  twoHolds,
  within,
} from './_two-holds';

//#region Fixtures

afterEach(stopServers);

const DUE_MS = 30;

interface Question {
  /** Holds call `a` until `dueAt` and resolves the harness, what names the call, and what it comes to. */
  ask(
    storage: StorageAdapter,
    dueAt: number,
  ): {
    harness: AgentHarness;
    executionId?: string;
    outcome: Promise<string>;
  };
  readonly answer: DecisionItem;
  readonly answered: string;
  readonly unanswered: string;
}

/** What the model is told of `a` once the turn is over. */
async function toldByTurn(
  harness: AgentHarness,
  { server }: ReturnType<typeof twoHolds>,
): Promise<string> {
  await harness.execute('start', as('start'));
  await harness.waitForIdle();
  return toldOf(server).a;
}

const QUESTIONS: Record<string, Question> = {
  'an approval': {
    ask: (storage, dueAt) => {
      const fixture = twoHolds();
      const harness = fixture.open(storage, 6e4, {
        approveToolCall: ({ toolName }) =>
          toolName === 'a'
            ? {
                action: 'hold',
                dueAt,
              }
            : {
                action: 'allow',
              },
      });
      return {
        harness,
        outcome: toldByTurn(harness, fixture).then((told) => `${fixture.runs.length}: ${told}`),
      };
    },
    answer: allow('a'),
    answered: '2: a',
    unanswered: "1: Tool call denied: nobody approved 'a' before the hold ran out",
  },
  'a result': {
    ask: (storage, dueAt) => {
      const fixture = twoHolds(
        async () =>
          hold({
            dueAt,
          }),
        undefined,
        {
          needsApproval: false,
        },
      );
      const harness = fixture.open(storage, 6e4, {
        approveToolCall: () => ({
          action: 'allow',
        }),
      });
      return {
        harness,
        outcome: toldByTurn(harness, fixture),
      };
    },
    answer: {
      type: 'noetic:decision',
      callId: 'call_a',
      output: 'given',
    },
    answered: 'given',
    unanswered: "Error: nobody answered 'a' before the hold ran out",
  },
  'a question of a step': {
    ask: (storage, dueAt) => {
      const harness = twoHolds().open(storage);
      const ctx = harness.createContext();
      const settled = holdAndWait({
        harness,
        ctx,
        record: {
          callId: 'call_a',
          name: 'ask',
          args: null,
          argsHash: heldArgsHash('ask', null),
          reason: 'question',
          dueAt,
          question: {
            message: 'Which?',
          },
        },
      });
      return {
        harness,
        executionId: ctx.id,
        outcome: settled.then(({ resolution }) => String(resolution?.output)),
      };
    },
    answer: {
      type: 'noetic:decision',
      callId: 'call_a',
      output: 'this one',
    },
    answered: 'this one',
    unanswered: 'undefined',
  },
};

/** Storage that waits for `act` ahead of its `nth` operation once the call is held and `isDue`. */
function interrupted(
  storage: StorageAdapter,
  {
    nth,
    isDue,
    act,
  }: {
    nth: number;
    isDue: () => boolean;
    act: () => Promise<unknown>;
  },
): StorageAdapter {
  let isHeld = false;
  let operations = 0;
  const before = async (): Promise<void> => {
    operations += isHeld && isDue() ? 1 : 0;
    if (operations === nth) {
      operations += 1;
      await act();
    }
  };
  const { swap } = storage;
  return {
    ...storage,
    get: async (key) => {
      await before();
      return storage.get(key);
    },
    set: async (key, value) => {
      await before();
      await storage.set(key, value);
      isHeld ||= key.includes(':held:');
    },
    delete: async (key) => {
      await before();
      await storage.delete(key);
    },
    ...(swap && {
      swap: async (key, prev, next) => {
        await before();
        const isSwapped = await swap(key, prev, next);
        isHeld ||= key.includes(':held:');
        return isSwapped;
      },
    }),
  };
}

/** Answers right before the `nth` thing storage is asked once the deadline has passed. */
async function answerBefore(
  nth: number,
  storage: StorageAdapter,
  { ask, answer }: Question,
): Promise<{
  said: string | undefined;
  outcome: string;
}> {
  const dueAt = Date.now() + DUE_MS;
  let send = (): Promise<string> => Promise.reject(new Error('not asked yet'));
  let sent: Promise<string> | undefined;
  const slow = interrupted(storage, {
    nth,
    isDue: () => Date.now() >= dueAt,
    act: async () => {
      sent = send();
      // On storage without `swap` it can have to wait for what this holds up.
      await Promise.race([
        sent,
        Bun.sleep(20),
      ]);
    },
  });
  const { harness, executionId, outcome } = ask(slow, dueAt);
  // With `swap` the answer comes from another host, and without it from the same one.
  const other = storage.swap ? twoHolds().open(storage) : harness;
  send = () =>
    other
      .execute(
        {
          ...answer,
          ...(executionId !== undefined && {
            executionId,
          }),
        },
        executionId === undefined ? THREAD : undefined,
      )
      .then(
        () => 'accepted',
        (error: unknown) => {
          assert(isNoeticError(error));
          return error.noeticError.kind;
        },
      );
  const result = {
    outcome: await within(outcome, 'the call'),
    said: sent && (await within(sent, 'the answer')),
  };
  await ignore(other.close());
  await ignore(harness.close());
  return result;
}

//#endregion

describe.each([
  ...STORAGES,
])('an answer as the deadline passes (storage: $kind)', ({ make }) => {
  it.each(Object.keys(QUESTIONS))('settles %s, or is refused', async (name) => {
    const question = QUESTIONS[name];
    const said: Array<string | undefined> = [];
    // Once it was refused, a few more: the call is settled in more than one step.
    for (let nth = 1; said.filter((was) => was !== 'accepted').length < 5; nth += 1) {
      const result = await answerBefore(nth, make(), question);
      said.push(result.said);
      expect({
        nth,
        ...result,
      }).toEqual({
        nth,
        said: result.said,
        outcome: result.said === 'accepted' ? question.answered : question.unanswered,
      });
    }
    expect(said).toContain('accepted');
    expect(said).toContain('hold_refused');
  }, 3e4);
});
