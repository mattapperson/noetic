/**
 * No question of a round is opened, and none of its tools starts, before the record has every call
 * of that round (spec 23a § Model-loop rounds). A steer that stops a stream whose response is
 * already complete is the hard case: the record has only the items up to the steer.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { ContextLayer, StorageAdapter } from '@noetic-tools/types';
import { frameworkCast, isNoeticError, SteerAction, SteerPoint } from '@noetic-tools/types';
import type { AgentHarness } from '../../src/harness/agent-harness';
import type { FakeOpenRouter } from '../_helpers';
import {
  as,
  askOnce,
  ignore,
  leftIn,
  STORAGES,
  sentTexts,
  stopServers,
  THREAD,
  toldOf,
  twoHolds,
  userText,
  within,
  writing,
} from './_two-holds';

//#region Fixtures

afterEach(stopServers);

/** Long enough that no turn parks. */
const LIVE = 6e4;
const STEER = 'and hurry';
/** Longer than the rest of a response takes that is sent whole. */
const RESPONSE_MS = 25;
const LEDGER = ':ledger:';

/** A round that asks for `count` calls, all of tools that need approval. */
function asksFor(count: number): typeof askOnce {
  return (input) => {
    const [first] = askOnce(input);
    assert(first);
    return JSON.stringify(input).includes('function_call_output')
      ? askOnce(input)
      : Array.from(
          {
            length: count,
          },
          (_, index) => ({
            ...first,
            id: `fc_${index}`,
            call_id: `call_${index}`,
          }),
        );
  };
}

/** Takes a steer as an item is done, once the rest of the response has come in. */
const slowToSteer = (): ContextLayer =>
  frameworkCast<ContextLayer>({
    id: 'slow-to-steer',
    slot: 0,
    scope: 'execution',
    hooks: {
      onSteer: async ({ point }: { point: SteerPoint }) => {
        if (point !== SteerPoint.ItemDone) {
          return {
            action: SteerAction.Defer,
          };
        }
        await Bun.sleep(RESPONSE_MS);
        return {
          action: SteerAction.Apply,
        };
      },
    },
  });

/** Which of the round's calls the ledger has. */
async function onRecord(storage: StorageAdapter, count: number): Promise<string[]> {
  const keys = (await storage.list('')).filter((key) => key.includes(LEDGER));
  const text = JSON.stringify(await Promise.all(keys.map((key) => storage.get(key))));
  return callIds(count).filter((callId) => text.includes(`"${callId}"`));
}

const callIds = (count: number): string[] =>
  Array.from(
    {
      length: count,
    },
    (_, index) => `call_${index}`,
  );

/** `storage`, with `before` run ahead of each write to the ledger. */
function aheadOfLedger(storage: StorageAdapter, before: () => Promise<void>): StorageAdapter {
  const { swap, swapGuarded } = storage;
  const ahead = async <T>(key: string, write: () => Promise<T>): Promise<T> => {
    if (key.includes(LEDGER)) {
      await before();
    }
    return write();
  };
  return {
    ...storage,
    set: (key, value) => ahead(key, () => storage.set(key, value)),
    swap: swap && ((key, prev, next) => ahead(key, () => swap(key, prev, next))),
    swapGuarded: swapGuarded && ((change) => ahead(change.key, () => swapGuarded(change))),
  };
}

const heldCallOf = (key: string): string | undefined => key.split(':held:')[1];

interface Start {
  storage: StorageAdapter;
  count: number;
  isSteered: boolean;
  after?: (key: string) => Promise<void>;
}

/** A turn whose first round asks for `count` calls, and is steered as the first of them is done. */
function start({ storage, count, isSteered, after = async () => {} }: Start): {
  harness: AgentHarness;
  server: FakeOpenRouter;
  runs: string[];
} {
  let sent = !isSteered;
  const { open, server, runs } = twoHolds(undefined, async (input) => {
    if (!sent) {
      sent = true;
      await harness.execute(
        [
          userText(STEER),
        ],
        as('steer', 'next-item'),
      );
    }
    return asksFor(count)(input);
  });
  const harness: AgentHarness = open(writing(storage, after), LIVE, {
    contextLayers: [
      slowToSteer(),
    ],
  });
  return {
    harness,
    server,
    runs,
  };
}

const allowed = (callId: string) =>
  ({
    type: 'noetic:decision',
    callId,
    action: 'allow',
  }) as const;

/** Resolves once the turn waits for a person. */
async function untilAsked(harness: AgentHarness): Promise<void> {
  const asked = async (): Promise<void> => {
    while ((await harness.pending(THREAD)).length === 0) {
      await Bun.sleep(1);
    }
  };
  await within(asked(), 'the first question');
}

/** Allows whatever is asked until the turn is over. Resolves the calls it allowed, in order. */
async function allowAll(harness: AgentHarness): Promise<string[]> {
  const given: string[] = [];
  let isOver = false;
  const over = harness.getAgentResponse(THREAD).finally(() => {
    isOver = true;
  });
  void ignore(over);
  const answer = async (): Promise<void> => {
    while (!isOver) {
      for (const { callId } of await harness.pending(THREAD)) {
        given.push(callId);
        await ignore(harness.execute(allowed(callId), THREAD));
      }
      await Bun.sleep(1);
    }
    await over;
  };
  await within(answer(), 'the turn', 5e3);
  return given;
}

//#endregion

describe.each([
  ...STORAGES,
])('a round of tool calls (storage: $kind)', ({ make }) => {
  describe.each([
    1,
    2,
    3,
  ])('of %i', (count) => {
    it.each([
      true,
      false,
    ])('is on record before anything of it starts (steered: %p)', async (isSteered) => {
      // Slower than the round gets to its calls, unless it waits.
      const storage = aheadOfLedger(make(), () => Bun.sleep(RESPONSE_MS));
      let atFirst: string[] | undefined;
      const opened = new Set<string>();
      const { harness, server } = start({
        storage,
        count,
        isSteered,
        after: async (key) => {
          const callId = heldCallOf(key);
          if (callId) {
            opened.add(callId);
            atFirst ??= await onRecord(storage, count);
          }
        },
      });
      await harness.execute('go', as('start'));
      void ignore(harness.getAgentResponse(THREAD));
      await untilAsked(harness);
      const cutOff = isSteered ? callIds(count).slice(1) : [];
      for (const callId of cutOff) {
        // Nobody was asked about it, so an answer to it must not pass for taken.
        const refused = await harness.execute(allowed(callId), THREAD).catch((error) => error);
        assert(isNoeticError(refused));
        expect(refused.noeticError.kind).toBe('hold_refused');
      }
      await allowAll(harness);
      assert(atFirst);
      // What the steer cut off is as if the model had never said it.
      expect(atFirst).toEqual(isSteered ? callIds(1) : callIds(count));
      expect([
        ...opened,
      ]).toEqual(atFirst);
      expect(Object.keys(toldOf(server))).toHaveLength(atFirst.length);
      expect(sentTexts(server).includes(STEER)).toBe(isSteered);
    });

    it.each([
      true,
      false,
    ])('opens nothing when storage refuses its record (steered: %p)', async (isSteered) => {
      const storage = aheadOfLedger(make(), async () => {
        throw new Error('disk');
      });
      const { harness, runs } = start({
        storage,
        count,
        isSteered,
      });
      await harness.execute('go', as('start'));
      const ended = harness.getAgentResponse(THREAD).then(
        ({ cut }) => cut?.reason ?? 'answered',
        (error: unknown) => (isNoeticError(error) ? error.noeticError.kind : String(error)),
      );
      if (!storage.swap) {
        // Without a lease a failed ledger write is logged, and the turn goes on.
        await untilAsked(harness);
        await harness.abort(THREAD);
        expect(await within(ended, 'the turn')).toBe('cancelled');
        return;
      }
      expect(await within(ended, 'the turn')).toBe('ledger_write_failed');
      expect((await storage.list('')).filter((key) => key.includes(':held:'))).toEqual([]);
      expect(runs).toEqual([]);
    });

    it.each([
      true,
      false,
    ])('loses no answer to a host that dies at any write (steered: %p)', async (isSteered) => {
      let tried = 0;
      for (let at = 1; ; at += 1) {
        const storage = make();
        let left: StorageAdapter | undefined;
        let writes = 0;
        const { harness } = start({
          storage,
          count,
          isSteered,
          after: async () => {
            writes += 1;
            if (writes === at) {
              left = await leftIn(storage, make);
            }
          },
        });
        await harness.execute('go', as('start'));
        await allowAll(harness);
        await harness.waitForIdle();
        if (!left) {
          break;
        }
        tried = at;
        const { open, server, runs } = twoHolds(undefined, asksFor(count));
        const next = open(left, LIVE);
        // A person answers what the dead host asked before anybody takes its turn up.
        const asked = (await next.pending(THREAD)).map(({ callId }) => callId);
        for (const callId of asked) {
          await next.execute(allowed(callId), THREAD);
        }
        await next.execute('go', as('start'));
        const again = await allowAll(next);
        expect(again.filter((callId) => asked.includes(callId))).toEqual([]);
        if (server.rounds.length > 0) {
          const told = Object.keys(toldOf(server)).map((name) => `call_${name}`);
          expect(asked.filter((callId) => !told.includes(callId))).toEqual([]);
        }
        expect(runs.length).toBeLessThanOrEqual(count);
        stopServers();
      }
      expect(tried).toBeGreaterThan(5);
    }, 6e4);
  });
});
