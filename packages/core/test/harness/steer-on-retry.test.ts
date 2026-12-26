/**
 * "The next attempt gets again the steers the failed one had applied, in their order, unless the
 * conversation holds them already" (spec 08 § Steers).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import type {
  ContextData,
  ContextLayer,
  DeliveryMode,
  Item,
  StorageAdapter,
} from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { schedule } from '../../src/builders/every';
import { loop } from '../../src/builders/loop-builder';
import { spawn } from '../../src/builders/spawn-builder';
import { runCode } from '../../src/builders/step-builders';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { messagesThat, told } from '../_helpers';
import {
  ALLOW_AGAIN,
  allow,
  allowOpen,
  as,
  askAgainAfter,
  askOnce,
  ignore,
  leftIn,
  rewritingLayer,
  STORAGES,
  sentTexts,
  settle,
  stopServers,
  THREAD,
  toldOf,
  twoHolds,
  untilOpen,
  userText,
  within,
  writing,
} from './_two-holds';

//#region Fixtures

afterEach(stopServers);

const STEER = 'and hurry';
/** Long enough that no turn parks. */
const LIVE = 6e4;
const BOTH = [
  'a',
  'b',
];
const SKIPPED = 'Skipped: a new message arrived before this tool call ran.';

type Rig = ReturnType<typeof twoHolds>;
type OpenOptions = NonNullable<Parameters<Rig['open']>[2]>;
type Wrap = NonNullable<OpenOptions['wrap']>;

const retrying =
  (maxAttempts: number): Wrap =>
  (agent) => ({
    ...agent,
    execution: {
      retry: {
        maxAttempts,
        backoff: 'fixed',
        initialDelay: 1,
      },
    },
  });

/** The ways a step runs again after it failed. */
const GRAPHS: ReadonlyArray<{
  where: string;
  wrap: Wrap;
}> = [
  {
    where: 'a step with `execution.retry`',
    wrap: retrying(3),
  },
  {
    where: "a step with `execution.retry` in a spawn with steers: 'forward'",
    wrap: (agent) =>
      spawn({
        id: 'worker',
        child: retrying(3)(agent),
        steers: 'forward',
      }),
  },
  {
    where: "a loop with onError: 'retry'",
    wrap: (agent) =>
      loop({
        id: 'loop',
        steps: [
          agent,
        ],
        until: () => ({
          stop: true,
        }),
        onError: () => 'retry',
      }),
  },
];

const steer = (
  harness: AgentHarness,
  text = STEER,
  mode: DeliveryMode = 'between-rounds',
): Promise<unknown> =>
  harness.execute(
    [
      userText(text),
    ],
    as(text, mode),
  );

/** The steers of the last model call. A spawned step does not see what started the turn. */
const heard = ({ server }: Rig): string[] => sentTexts(server).filter((text) => text !== 'go');

/** Resolves once the model was asked `count` times. */
function untilAsked({ server }: Rig, count: number): Promise<void> {
  const asked = async (): Promise<void> => {
    while (server.rounds.length < count) {
      await Bun.sleep(1);
    }
  };
  return within(asked(), `request ${count}`);
}

/** Starts the turn, and waits until it asks about both calls. */
async function start(harness: AgentHarness): Promise<void> {
  await harness.execute('go', as('start'));
  await untilOpen(harness, BOTH);
}

/** Allows every call the turn asks about, and resolves with its answer. */
async function finish(harness: AgentHarness): Promise<string> {
  const answered = harness.getAgentResponse(THREAD);
  let isOver = false;
  const over = answered.finally(() => {
    isOver = true;
  });
  const allowAll = async (): Promise<void> => {
    while (!isOver) {
      for (const { callId, questionId } of await harness.pending(THREAD)) {
        await ignore(
          harness.execute(
            [
              {
                type: 'noetic:decision',
                callId,
                questionId,
                action: 'allow',
              },
            ],
            THREAD,
          ),
        );
      }
      await Bun.sleep(1);
    }
  };
  await within(
    Promise.all([
      over,
      allowAll(),
    ]),
    'the turn',
  );
  return (await answered).text;
}

/** Allows both calls, and resolves with the turn's answer. */
async function allowBoth(harness: AgentHarness): Promise<string> {
  await untilOpen(harness, BOTH);
  await harness.execute(
    [
      allow('a'),
      allow('b'),
    ],
    THREAD,
  );
  const { text } = await within(harness.getAgentResponse(THREAD), 'the turn');
  await within(harness.waitForIdle(), 'the thread');
  return text;
}

/** The steer has an answer, so neither it nor a copy of it runs. */
async function expectAnswered(rig: Rig, harness: AgentHarness): Promise<void> {
  const asked = rig.server.rounds.length;
  expect(await messagesThat(harness, 'answered')).toContain(STEER);
  await steer(harness);
  await settle();
  expect(rig.server.rounds).toHaveLength(asked);
}

/** Has every steer do what `verdict` says, besides applying it. */
function layerWith(hooks: Record<string, unknown>): ContextLayer {
  return frameworkCast<ContextLayer>({
    id: 'layer',
    slot: 1,
    scope: 'execution',
    hooks,
  });
}

//#endregion

describe.each([
  ...STORAGES,
])('a steer applied in an attempt that failed (storage: $kind)', ({ make }) => {
  describe.each([
    ...GRAPHS,
  ])('$where', ({ wrap }) => {
    it.each<DeliveryMode>([
      'between-rounds',
      'next-item',
    ])('is heard by the next one, which asks about the calls it skipped (%s)', async (mode) => {
      const rig = twoHolds();
      rig.server.dropAt.add(2);
      const harness = rig.open(make(), LIVE, {
        wrap,
      });
      await start(harness);
      await steer(harness, STEER, mode);
      await untilAsked(rig, 3);

      expect(await allowBoth(harness)).toBe('done');
      expect(rig.server.rounds).toHaveLength(4);
      expect(heard(rig)).toEqual([
        STEER,
      ]);
      expect(toldOf(rig.server)).toEqual({
        a: 'a',
        b: 'b',
      });
      expect(rig.runs.toSorted()).toEqual(BOTH);
      await expectAnswered(rig, harness);
    });

    it('is heard when the round that took it had recorded', async () => {
      const rig = twoHolds(undefined, askAgainAfter(STEER));
      rig.server.dropAt.add(3);
      const harness = rig.open(make(), LIVE, {
        wrap,
      });
      await start(harness);
      await steer(harness);
      await untilOpen(harness, [
        'again',
      ]);
      await harness.execute(
        [
          ALLOW_AGAIN,
        ],
        THREAD,
      );
      await untilAsked(rig, 4);
      expect(heard(rig)).toEqual([
        STEER,
      ]);
      await untilOpen(harness, [
        'again',
      ]);
      await allowOpen(harness, 'again');
      const { text } = await within(harness.getAgentResponse(THREAD), 'the turn');

      expect(text).toBe('done');
      expect(heard(rig)).toEqual([
        STEER,
      ]);
      // The next attempt starts over, the calls that had finished with it.
      expect(rig.runs).toEqual([
        'a',
        'a',
      ]);
      await expectAnswered(rig, harness);
    });

    it('keeps its place among the others, and is not heard twice when sent again', async () => {
      const rig = twoHolds();
      rig.server.dropAt.add(2);
      const harness = rig.open(make(), LIVE, {
        wrap,
      });
      await start(harness);
      await Promise.all([
        steer(harness, 'one'),
        steer(harness, 'two'),
      ]);
      await untilAsked(rig, 2);
      await Promise.all([
        steer(harness, 'one'),
        steer(harness, 'three'),
      ]);
      await untilAsked(rig, 3);
      await steer(harness, 'two');
      await settle();
      expect(await allowBoth(harness)).toBe('done');

      expect(heard(rig)).toEqual([
        'one',
        'two',
        'three',
      ]);
      expect(rig.server.rounds.length).toBeLessThanOrEqual(5);
    });
  });

  it('is heard once by a host that goes on when the first dies between two attempts', async () => {
    const storage = make();
    const left: StorageAdapter[] = [];
    const first = twoHolds(undefined, async (input) => {
      if (first.server.rounds.length === 3) {
        left.push(await leftIn(storage, make));
      }
      return askOnce(input);
    });
    first.server.dropAt.add(2);
    const dying = first.open(storage, LIVE, {
      wrap: retrying(3),
    });
    await start(dying);
    await steer(dying);
    await untilAsked(first, 3);
    await untilOpen(dying, BOTH);
    expect(left).toHaveLength(1);

    const [found] = left;
    const next = twoHolds();
    const harness = next.open(found ?? make(), LIVE, {
      wrap: retrying(3),
    });
    await harness.execute('go', as('start'));
    const { text } = await within(harness.getAgentResponse(THREAD), 'the turn');
    expect(text).toBe('done');
    // It goes on from the round the first attempt had recorded.
    expect(next.server.rounds).toHaveLength(1);
    expect(sentTexts(next.server)).toEqual([
      'go',
      STEER,
    ]);
    expect(toldOf(next.server)).toEqual({
      a: SKIPPED,
      b: SKIPPED,
    });
    await expectAnswered(next, harness);
  });

  it('is heard once by whichever host goes on, wherever in the retry the first dies', async () => {
    const storage = make();
    const left: StorageAdapter[] = [];
    let isSent = false;
    const first = twoHolds(undefined, askAgainAfter(STEER));
    first.server.dropAt.add(3);
    const dying = first.open(
      writing(storage, async () => {
        if (isSent) {
          left.push(await leftIn(storage, make));
        }
      }),
      LIVE,
      {
        wrap: retrying(3),
      },
    );
    await start(dying);
    await steer(dying);
    isSent = true;
    await finish(dying);
    expect(sentTexts(first.server)).toEqual([
      'go',
      STEER,
    ]);
    expect(left.length).toBeGreaterThan(5);

    for (const found of left) {
      const next = twoHolds(undefined, askAgainAfter(STEER));
      const harness = next.open(found, LIVE, {
        wrap: retrying(3),
      });
      await harness.execute('go', as('start'));
      expect(await finish(harness)).toBe('done');
      if (next.server.rounds.length > 0) {
        expect(sentTexts(next.server)).toEqual([
          'go',
          STEER,
        ]);
      }
      await expectAnswered(next, harness);
    }
  });

  it('is heard by the next attempt of a `runCode` step that calls the model itself', async () => {
    const rig = twoHolds();
    rig.server.dropAt.add(1);
    const isSent = Promise.withResolvers<void>();
    const harness = rig.open(make(), LIVE, {
      wrap: () =>
        runCode<ContextData, string, string>({
          id: 'code',
          execute: async (_input, ctx) => {
            await isSent.promise;
            await ctx.harness.callModel({
              model: 'test/model',
              items: ctx.itemLog.items,
              ctx,
            });
            return 'done';
          },
          execution: {
            retry: {
              maxAttempts: 2,
              backoff: 'fixed',
              initialDelay: 1,
            },
          },
        }),
    });
    await harness.execute('go', as('start'));
    await steer(harness);
    isSent.resolve();
    const { text } = await within(harness.getAgentResponse(THREAD), 'the turn');

    expect(text).toBe('done');
    expect(sentTexts(rig.server)).toEqual([
      'go',
      STEER,
    ]);
    await expectAnswered(rig, harness);
  });

  it('is heard by the next run of a schedule that goes on after an error', async () => {
    const rig = twoHolds();
    rig.server.dropAt.add(2);
    const harness = rig.open(make(), LIVE, {
      wrap: (agent) =>
        schedule({
          id: 'schedule',
          step: agent,
          interval: 1,
        }),
    });
    await start(harness);
    await steer(harness);
    await untilAsked(rig, 3);
    expect(sentTexts(rig.server)).toEqual([
      'go',
      STEER,
    ]);
    await harness.abort(THREAD);
  });

  it('is heard by the next one when it had stopped the answer of the failed one', async () => {
    const rig: Rig = twoHolds(undefined, async (input) => {
      if (rig.server.rounds.length === 1) {
        await steer(harness, STEER, 'next-item');
      }
      return askOnce(input);
    });
    rig.server.dropAt.add(2);
    const harness = rig.open(make(), LIVE, {
      wrap: retrying(3),
    });
    await harness.execute('go', as('start'));
    await untilAsked(rig, 3);
    // The first answer was cut after its first call.
    expect(JSON.stringify(rig.server.rounds[1]?.input)).not.toContain('call_b');

    expect(await allowBoth(harness)).toBe('done');
    expect(sentTexts(rig.server)).toEqual([
      'go',
      STEER,
    ]);
    await expectAnswered(rig, harness);
  });

  it.each([
    {
      what: 'is heard once its turn is sent again',
      isReplaced: false,
    },
    {
      what: 'is to be sent again if an interrupt replaces its turn',
      isReplaced: true,
    },
  ])('$what, after every attempt failed', async ({ isReplaced }) => {
    const rig = twoHolds();
    rig.server.dropAt.add(2).add(4);
    const harness = rig.open(make(), LIVE, {
      wrap: retrying(2),
    });
    await start(harness);
    await steer(harness);
    await untilAsked(rig, 3);
    await untilOpen(harness, BOTH);
    await harness.execute(
      [
        allow('a'),
        allow('b'),
      ],
      THREAD,
    );
    expect(await told(harness.getAgentResponse(THREAD))).toContain('Stream ended');
    await settle();
    expect(rig.server.rounds).toHaveLength(4);
    expect(await messagesThat(harness, 'waiting')).toEqual([
      STEER,
    ]);

    if (isReplaced) {
      await harness.execute('something else', as('other', 'interrupt'));
      await untilOpen(harness, BOTH);
      expect(await messagesThat(harness, 'retry')).toContain(STEER);
      return;
    }
    await harness.execute('go', as('start'));
    const { text } = await within(harness.getAgentResponse(THREAD), 'the turn');
    expect(text).toBe('done');
    expect(sentTexts(rig.server)).toEqual([
      'go',
      STEER,
    ]);
    await expectAnswered(rig, harness);
  });

  it.each<{
    what: string;
    layers: ContextLayer[];
  }>([
    {
      what: 'a layer rewrote it',
      layers: [
        rewritingLayer(),
      ],
    },
    {
      what: 'a layer rewrote it and asked for recall, which has it join the log',
      layers: [
        rewritingLayer(),
        layerWith({
          recall: async () => 'a memory',
          onSteer: async () => ({
            recall: true,
          }),
        }),
      ],
    },
    {
      what: 'a layer rewrote its items on their way to the log and asked for recall',
      layers: [
        layerWith({
          recall: async () => 'a memory',
          onSteer: async () => ({
            recall: true,
          }),
          onItemAppend: async ({ items }: { items: Item[] }) => ({
            items: items.map((item) => ({
              ...item,
              id: crypto.randomUUID(),
            })),
          }),
        }),
      ],
    },
  ])('is heard once when $what', async ({ layers }) => {
    const rig = twoHolds();
    rig.server.dropAt.add(2);
    const harness = rig.open(make(), LIVE, {
      wrap: retrying(3),
      contextLayers: layers,
    });
    await start(harness);
    await steer(harness);
    expect(await finish(harness)).toBe('done');
    await within(harness.waitForIdle(), 'the thread');

    expect(sentTexts(rig.server).filter((text) => text === STEER)).toEqual([
      STEER,
    ]);
    await expectAnswered(rig, harness);
  });
});
