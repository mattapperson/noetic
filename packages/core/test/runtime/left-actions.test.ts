/** Which actions on record can be the one that a step is about to begin (spec 23a § Actions that no step came to). */

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { Action, LeftAction } from '../../src/runtime/durable/left-actions';
import { LeftActions, RULE } from '../../src/runtime/durable/left-actions';
import type { StepLedgerEntry } from '../../src/runtime/durable/step-ledger';
import { createStepLedgerStore, StepLedger } from '../../src/runtime/durable/step-ledger';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { quickLooks } from '../harness/_worker';

const LEFT: Action = {
  place: '/code#0/pays#1',
  call: 'a',
};
const about = (place: string, call = 'a') => ({
  place,
  calls: [
    call,
  ],
});

function actionsWith(...left: LeftAction[]): LeftActions {
  const actions = new LeftActions();
  for (const action of left) {
    actions.add({
      isEarlier: true,
      ...action,
    });
  }
  return actions;
}

function startAt(actions: LeftActions, place: string): string {
  actions.noteStarted(place, 'h');
  return place;
}

describe('LeftActions with another call', () => {
  const EARLIER = {
    ...LEFT,
    isEarlier: true,
    name: 'pays',
  } as const;
  const other = {
    ...about('/code#0/pays:h#0', 'b'),
    name: 'pays',
  };
  const leftBy = (): LeftActions => {
    const actions = actionsWith(EARLIER);
    startAt(actions, other.place);
    return actions;
  };

  it('finds what an earlier run did, and nothing that this one did', () => {
    expect(leftBy().find(other)).toMatchObject({
      ...LEFT,
      match: 'other',
    });
    const own = new LeftActions();
    own.add(LEFT);
    startAt(own, other.place);
    expect(own.find(other)).toBeUndefined();
  });

  it('finds none of another tool, and none for a model', () => {
    expect(
      leftBy().find({
        ...other,
        name: 'ships',
      }),
    ).toBeUndefined();
    expect(
      leftBy().find({
        ...other,
        isOfModel: true,
      }),
    ).toBeUndefined();
  });

  it('holds nothing up once a step came to it, or took its result', () => {
    const stood = leftBy();
    stood.stand(LEFT);
    expect(stood.find(other)).toBeUndefined();
    const served = leftBy();
    served.claim(LEFT);
    served.serve(LEFT, '/code#0/pays:g#0');
    expect(served.find(other)).toBeUndefined();
    expect(served.isServedFrom('/code#0')).toBe(false);
    expect(served.isServedFrom(LEFT.place)).toBe(true);
  });

  it('holds only the same call up once the host went past it', () => {
    const actions = leftBy();
    expect(
      actions.earlierWithin([
        LEFT.place,
      ]),
    ).toHaveLength(1);
    actions.pass(LEFT);
    expect(
      actions.earlierWithin([
        LEFT.place,
      ]),
    ).toEqual([]);
    expect(actions.find(other)).toBeUndefined();
    expect(actions.find(about(other.place))?.match).toBe('same');
  });

  it('lists what no step came back to, first that of which nobody knows what it did', () => {
    const actions = leftBy();
    const cutOff = {
      ...EARLIER,
      place: '/code#0/ships#0',
    };
    actions.noteFinished(LEFT);
    actions.add(cutOff);
    actions.add({
      ...EARLIER,
      place: '/code#0/asks#0',
      isWaiting: true,
    });
    const places = (): string[] => actions.leftBehind().map(({ place }) => place);
    expect(places()).toEqual([
      cutOff.place,
      LEFT.place,
    ]);
    actions.stand(cutOff);
    expect(places()).toEqual([
      LEFT.place,
    ]);
    actions.pass(LEFT);
    expect(places()).toEqual([]);
  });

  it('lists what this run did itself, but not what a model called', () => {
    const own = {
      place: '/code#0/pays:h#0',
      call: 'b',
      name: 'pays',
      shown: '{}',
    };
    const actions = new LeftActions();
    actions.begin(own);
    actions.begin({
      ...LEFT,
      place: '/code#0/agent#0',
    });
    expect(actions.leftBehind()).toEqual([
      {
        ...own,
        isFinished: false,
      },
    ]);
    actions.noteFinished(own);
    expect(actions.leftBehind()).toMatchObject([
      {
        isFinished: true,
      },
    ]);
    actions.forget(own);
    expect(actions.leftBehind()).toEqual([]);
  });

  it('holds up by one that finished as the rule says', () => {
    const actions = leftBy();
    actions.noteFinished(LEFT);
    expect(actions.find(other) !== undefined).toBe(RULE.holdsForFinished);
  });

  it('leads a call to where it waited for an answer', () => {
    const actions = actionsWith({
      ...LEFT,
      isWaiting: true,
    });
    startAt(actions, other.place);
    expect(actions.waitingFor(other)).toBeUndefined();
    expect(actions.find(about(other.place))).toBeUndefined();
  });
});

describe('LeftActions', () => {
  it('finds the same call at another number, and none of another call or id', () => {
    const actions = actionsWith(LEFT);
    startAt(actions, '/code#0/pays:h#0');
    startAt(actions, '/code#0/books:h#0');
    expect(actions.find(about('/code#0/pays:h#0'))).toMatchObject(LEFT);
    expect(actions.find(about('/code#0/pays:h#0', 'b'))?.match).toBe('other');
    expect(actions.find(about('/code#0/books:h#0'))).toBeUndefined();
  });

  it('finds what does not say which call it was', () => {
    const actions = actionsWith({
      place: LEFT.place,
    });
    startAt(actions, '/code#0/pays:h#0');
    expect(actions.find(about('/code#0/pays:h#0', 'b'))?.place).toBe(LEFT.place);
  });

  it('tells ids with a colon apart, and knows them in the paths of an earlier release', () => {
    const actions = actionsWith(
      {
        place: '/code#0/pays:ann:h#0',
        call: 'a',
      },
      {
        place: '/code#0/pays:cid#1',
        call: 'c',
      },
    );
    startAt(actions, '/code#0/pays:bob:h#0');
    expect(actions.find(about('/code#0/pays:bob:h#0'))).toBeUndefined();
    startAt(actions, '/code#0/pays:ann:i#0');
    expect(actions.find(about('/code#0/pays:ann:i#0'))?.match).toBe('same');
    startAt(actions, '/code#0/pays:cid:h#0');
    expect(actions.find(about('/code#0/pays:cid:h#0', 'c'))?.match).toBe('same');
  });

  it('keeps the key of an action that only one of its records has', () => {
    const actions = actionsWith(LEFT, {
      ...LEFT,
      key: 'first~1',
    });
    startAt(actions, '/code#0/pays:h#0');
    expect(actions.find(about('/code#0/pays:h#0'))?.key).toBe('first~1');
  });

  it('has no two calls share the key of a place', () => {
    const actions = actionsWith(LEFT, {
      ...LEFT,
      call: 'b',
      key: `run:${LEFT.place}~3`,
    });
    expect(actions.numberOf(LEFT.place, LEFT.call)).toBe(0);
    expect(actions.numberOf(LEFT.place, 'b')).toBe(3);
    expect(actions.numberOf(LEFT.place, 'c')).toBe(4);
    expect(actions.numberOf('/code#0/pays#7', 'c')).toBe(0);
  });

  it('gives a call that asks again the question that it has', () => {
    const second = {
      ...LEFT,
      place: '/code#0/pays#2',
    };
    const actions = actionsWith(LEFT, second);
    startAt(actions, '/code#0/pays:h#0');
    const asks = about('/code#0/pays:h#0');
    const first = actions.find(asks);
    assert(first);
    actions.ask(first, asks);
    expect(actions.find(asks)?.place).toBe(first.place);
  });

  it('gives two equal calls side by side a question each', () => {
    const second = {
      ...LEFT,
      place: '/code#0/pays#2',
    };
    const actions = actionsWith(LEFT, second);
    startAt(actions, '/code#0/pays:h#0');
    const first = actions.find(about('/code#0/pays:h#0'));
    assert(first);
    actions.ask(first, about('/code#0/pays:h#0'));
    startAt(actions, '/code#0/pays:i#0');
    const other = actions.find(about('/code#0/pays:i#0'));
    expect(
      new Set([
        first.place,
        other?.place,
      ]),
    ).toEqual(
      new Set([
        LEFT.place,
        second.place,
      ]),
    );
  });

  it('has a step stand only by its own calls at its place', () => {
    const own = {
      place: '/code#0/agent#0',
      call: 'a',
    };
    const others = {
      ...own,
      call: 'b',
    };
    const actions = actionsWith(own, others);
    actions.standAt(
      own.place,
      new Set([
        'a',
      ]),
    );
    expect(actions.leftWithin('/code#0')).toMatchObject([
      others,
    ]);
  });

  it('knows the next try of a failed step under its new name, when its record names no call', () => {
    const old = {
      place: '/code#0/holds#0/pays#0',
    };
    const actions = actionsWith(old);
    actions.noteStarted('/code#0/holds#0', 'h');
    actions.noteStarted(old.place, 'i');
    actions.stand(old);
    actions.end('/code#0/holds#0');
    actions.noteStarted('/code#0/holds:h#0', 'h');
    actions.noteStarted('/code#0/holds:h#0/pays:i#0', 'i');
    expect(actions.find(about('/code#0/holds:h#0/pays:i#0'))).toMatchObject(old);
    actions.noteStarted('/code#0/holds:j#0', 'j');
    actions.noteStarted('/code#0/holds:j#0/pays:i#0', 'i');
    expect(actions.find(about('/code#0/holds:j#0/pays:i#0'))).toBeUndefined();
  });

  it('leaves alone what other code did', () => {
    const actions = actionsWith({
      ...LEFT,
      place: '/other#0/pays#1',
    });
    startAt(actions, '/code#0/pays:h#0');
    expect(actions.find(about('/code#0/pays:h#0'))).toBeUndefined();
  });

  it('gives an action to one step only', () => {
    const place = '/code#0/pays:h#0';
    const claimed = actionsWith(LEFT);
    startAt(claimed, place);
    claimed.claim(LEFT);
    expect(claimed.find(about(place))).toBeUndefined();

    const stood = actionsWith(LEFT);
    startAt(stood, place);
    stood.stand(LEFT);
    expect(stood.find(about(place))).toBeUndefined();

    const replayed = actionsWith(LEFT);
    startAt(replayed, place);
    replayed.noteReplayed('/code#0/pays#1', 'other');
    expect(replayed.find(about(place))).toBeUndefined();
  });

  it('asks for what is beneath a step once that starts over', () => {
    const actions = actionsWith(LEFT);
    startAt(actions, '/code#0/pays:h#0');
    actions.noteReplayed(LEFT.place, 'other');
    actions.restart('/code#0');
    expect(actions.find(about('/code#0/pays:h#0'))).toMatchObject(LEFT);
  });

  it('keeps what a failed step did for its next try', () => {
    const place = '/code#0/holds:h#0';
    const paid = {
      place: `${place}/pays:h#0`,
    };
    const actions = actionsWith(paid);
    startAt(actions, place);
    startAt(actions, paid.place);
    actions.stand(paid);
    actions.end(place);
    startAt(actions, '/code#0/holds:i#0/pays:i#0');
    expect(actions.find(about('/code#0/holds:i#0/pays:i#0'))).toBeUndefined();
    startAt(actions, `${place}/pays:i#0`);
    expect(actions.find(about(`${place}/pays:i#0`))).toMatchObject(paid);
  });

  it('counts a start as anew only after a refusal', () => {
    const actions = actionsWith();
    actions.end(LEFT.place);
    expect(actions.timesAnew(LEFT.place)).toBe(0);
    actions.refuse(LEFT.place);
    actions.end(LEFT.place);
    actions.end(LEFT.place);
    expect(actions.timesAnew(LEFT.place)).toBe(1);
  });
});

it('finds a result that this run recorded at a number of an earlier release', async () => {
  const entry = (path: string, inputHash: string): StepLedgerEntry => ({
    path,
    stepId: 'pays',
    kind: 'runCode',
    output: 1,
    inputHash,
    completedAt: '2026-01-01T00:00:00.000Z',
  });
  const first = entry('/code#0/pays#0', 'a');
  const ledger = new StepLedger({
    executionId: 'e',
    store: createStepLedgerStore({
      storage: createInMemoryStorage(),
    }),
    recovered: {
      entries: new Map([
        [
          first.path,
          first,
        ],
      ]),
      seqs: new Map([
        [
          first.path,
          0,
        ],
      ]),
      nextSeq: 1,
    },
  });
  const placeOf = (inputHash: string): string | undefined =>
    ledger.olderPlaceOf(`/code#0/pays:${inputHash}#0`, {
      start: '/code#0/pays#',
      at: 1,
      inputHash,
      call: undefined,
      kind: 'runCode',
      isTaken: () => false,
      isExpected: () => false,
    });
  expect(placeOf('b')).toBeUndefined();
  await ledger.record(entry('/code#0/pays#1', 'b'));
  ledger.replayWithin('/code#0');
  expect(placeOf('b')).toBe('/code#0/pays#1');
});

describe('a claim of an action that begins anew', () => {
  const CLAIM = /\/claimed:/;
  const PAID: Action = {
    place: '/code#0/pays:h#0',
    call: 'a',
  };
  /** Storage of a run whose action was made, and that a person let its step make once more. */
  async function allowedAgain() {
    const storage = createInMemoryStorage();
    const store = createStepLedgerStore({
      storage,
    });
    const load = async () =>
      new StepLedger({
        executionId: 'e',
        store,
        recovered: await store.load('e'),
      });
    const first = await load();
    await first.begin(PAID);
    await first.keepDone(PAID, 'paid once');
    const ledger = await load();
    await ledger.settleSent(`e:${PAID.place}`);
    const claims = async () => (await storage.list('')).filter((key) => CLAIM.test(key));
    expect(await claims()).toHaveLength(1);
    return {
      storage,
      ledger,
      load,
      claims,
    };
  }

  /** Whether a run that comes back finds the action, for a step elsewhere that makes the same call. */
  async function isFound(ledger: StepLedger): Promise<boolean> {
    const place = '/code#0/pays:other#0';
    ledger.actions.noteStarted(place, 'other');
    return ledger.actions.find(about(place)) !== undefined;
  }

  it('is gone from storage, so that the next run finds what was done', async () => {
    const { ledger, load, claims } = await allowedAgain();
    expect(await isFound(await load())).toBe(false);
    await ledger.begin(PAID);
    expect(await claims()).toEqual([]);
    await ledger.keepDone(PAID, 'paid twice');
    expect(await isFound(await load())).toBe(true);
  });

  it.each([
    true,
    false,
  ])('stops the action if storage fails to drop it (dropped all the same: %p)', async (lands) => {
    const { storage, ledger, load, claims } = await allowedAgain();
    const drop = storage.delete.bind(storage);
    storage.delete = async (key) => {
      if (lands) {
        await drop(key);
      }
      throw new Error('storage is away');
    };
    await expect(ledger.begin(PAID)).rejects.toMatchObject({
      noeticError: {
        kind: 'ledger_write_failed',
      },
    });
    storage.delete = drop;
    // Nothing was done: what a person allowed still counts, or they are asked once more.
    expect(await claims()).toHaveLength(lands ? 0 : 1);
    const next = await load();
    expect(await isFound(next)).toBe(lands);
    await next.begin(PAID);
    expect(await claims()).toEqual([]);
  });
});

describe('what the code of a tool did, for the result of its call', () => {
  const STEP = '/code#0/agent:h#0';
  const CODE = `${STEP}/call:acp:c-1`;
  const OUTER = {
    place: STEP,
    call: 'pay',
    nth: 0,
    code: CODE,
    name: 'pay',
    isOfModel: true,
  } as const;
  const INNER = {
    place: `${CODE}/send:h#0`,
    call: 'a',
    name: 'send',
  } as const;
  const NEXT = '/code#0/agent:other#0';
  const outerAt = (place: string) => ({
    place,
    calls: [
      'pay',
    ],
    nth: 0,
    name: 'pay',
    isOfModel: true,
  });
  /** The step that the code of the call `c-2` starts to pay with. */
  const innerIn = ({ actions }: StepLedger) => ({
    ...about(startAt(actions, `${NEXT}/call:acp:c-2/send:h#0`)),
    name: 'send',
  });
  const go = (): void => undefined;

  /** A run in which a tool paid, and what loads it again. */
  async function paid({ isDone = true, code = true } = {}) {
    const store = createStepLedgerStore({
      storage: createInMemoryStorage(),
    });
    const load = async () => {
      const ledger = new StepLedger({
        executionId: 'e',
        store,
        recovered: await store.load('e'),
      });
      ledger.actions.noteStarted(NEXT, 'other');
      return ledger;
    };
    const ledger = await load();
    await ledger.keepDone(INNER, 'sent');
    if (isDone) {
      await ledger.keepDone(
        code
          ? OUTER
          : {
              ...OUTER,
              code: undefined,
            },
        'paid',
      );
    }
    return load;
  }

  it('is no other step’s once a step went on with the result, also in the next run', async () => {
    const load = await paid();
    const ledger = await load();
    expect(await ledger.leftAction(outerAt(NEXT), go)).toMatchObject({
      result: {
        output: 'paid',
      },
    });
    expect(ledger.actions.find(innerIn(ledger))).toBeUndefined();

    const next = await load();
    expect(
      next.doneOf({
        place: NEXT,
        call: 'pay',
        nth: 0,
      }),
    ).toMatchObject({
      output: 'paid',
    });
    expect(next.actions.find(innerIn(next))).toBeUndefined();
  });

  it('is found again if the step that had the result starts over and makes another call', async () => {
    const ledger = await (await paid())();
    await ledger.leftAction(outerAt(NEXT), go);
    ledger.actions.end(NEXT);
    ledger.actions.noteStarted(NEXT, 'other');
    expect(ledger.actions.find(innerIn(ledger))).toMatchObject(INNER);
  });

  it('is not told by the result any more once a step elsewhere has it: a person is asked', async () => {
    const load = await paid();
    const ledger = await load();
    expect(await ledger.leftAction(innerIn(ledger), go)).toMatchObject({
      result: {
        output: 'sent',
      },
    });
    for (const run of [
      ledger,
      await load(),
    ]) {
      const left = await run.leftAction(outerAt(NEXT), go);
      expect(left).toMatchObject({
        place: STEP,
        match: 'same',
      });
      expect(left?.result).toBeUndefined();
      expect(run.doneOf(OUTER)).toBeUndefined();
    }
  });

  it('is there for the call that is made anew, once a person allowed that', async () => {
    const ledger = await (
      await paid({
        isDone: false,
      })
    )();
    ledger.actions.add({
      ...OUTER,
      isEarlier: true,
    });
    const left = await ledger.leftAction(outerAt(NEXT), go);
    assert(left);
    expect(left.result).toBeUndefined();
    expect(ledger.actions.find(innerIn(ledger))).toBeUndefined();
    const own = {
      place: NEXT,
      call: 'pay',
      nth: 0,
      code: `${NEXT}/call:acp:c-2`,
    };
    await ledger.claim(left, own, {
      isOwn: true,
    });
    await ledger.begin(own);
    expect(await ledger.leftAction(innerIn(ledger), go)).toMatchObject({
      result: {
        output: 'sent',
      },
    });
  });

  it('waits with the call that a person is asked about, and is told with their answer', async () => {
    const ledger = await (
      await paid({
        isDone: false,
      })
    )();
    ledger.actions.add({
      ...OUTER,
      isEarlier: true,
    });
    ledger.actions.stand(OUTER);
    ledger.actions.ask(OUTER);
    expect(ledger.actions.find(innerIn(ledger))).toBeUndefined();
    await ledger.begin({
      ...OUTER,
      isAnswered: true,
    });
    expect(ledger.actions.find(innerIn(ledger))).toBeUndefined();
    // The call is made again instead: its steps come to what it did.
    await ledger.begin(OUTER);
    expect(ledger.actions.find(innerIn(ledger))).toMatchObject(INNER);
  });

  it('is left to any step if an earlier release did not note where the code ran', async () => {
    const ledger = await (
      await paid({
        code: false,
      })
    )();
    expect((await ledger.leftAction(outerAt(NEXT), go))?.result).toMatchObject({
      output: 'paid',
    });
    expect(ledger.actions.find(innerIn(ledger))).toMatchObject(INNER);
  });
});

describe('an action that a person is asked about', () => {
  const PAID = {
    place: '/code#0/pays:h#0',
    call: 'a',
  } as const;
  const first = about('/code#0/pays:x#0');
  const second = about('/code#0/pays:x#1');

  /** The first of two equal calls has the question about the one that an earlier run made. */
  function asked(): LeftActions {
    const actions = actionsWith(PAID);
    startAt(actions, first.place);
    startAt(actions, second.place);
    actions.ask(PAID, first);
    return actions;
  }

  it('is that of the call that asks, and an equal one is one more', () => {
    const actions = asked();
    expect(actions.find(first)).toMatchObject(PAID);
    expect(actions.find(second)).toBeUndefined();
  });

  it('is found by an equal call once the question ended without an answer', () => {
    const actions = asked();
    actions.unask(PAID);
    expect(actions.find(second)).toMatchObject(PAID);
  });

  it('is found by an equal call once the step that asked failed', () => {
    const actions = asked();
    actions.end(first.place);
    expect(actions.find(second)).toMatchObject(PAID);
  });

  it('is refused to an equal call too after a no', async () => {
    const store = createStepLedgerStore({
      storage: createInMemoryStorage(),
    });
    const ledger = new StepLedger({
      executionId: 'e',
      store,
      recovered: await store.load('e'),
    });
    ledger.actions.add({
      ...PAID,
      isEarlier: true,
    });
    startAt(ledger.actions, first.place);
    startAt(ledger.actions, second.place);
    ledger.actions.ask(PAID, first);
    await ledger.deny(PAID, {
      action: 'deny',
    });
    const left = ledger.actions.find(second);
    assert(left);
    expect(ledger.denialOf(left)).toEqual({
      action: 'deny',
    });
  });
});

describe('a call of an ACP agent whose result has no mark, as that could not be written', () => {
  const STEP = '/code#0/coder:h#0';
  const NEXT = '/code#0/coder:other#0';
  const DONE = {
    place: STEP,
    call: 'pay',
    nth: 1,
  } as const;
  const callAt = (place: string) => ({
    place,
    calls: [
      'pay',
    ],
    nth: 0,
    isOfModel: true,
  });

  /** A later run of code whose agent made the call, and what its record says besides the result. */
  async function after(output: object, hasMark = false): Promise<StepLedger> {
    const store = createStepLedgerStore({
      storage: createInMemoryStorage(),
    });
    const load = async () =>
      new StepLedger({
        executionId: 'e',
        store,
        recovered: await store.load('e'),
      });
    const ledger = await load();
    if (hasMark) {
      await ledger.keepDone(
        {
          ...DONE,
          isOfModel: true,
        },
        {
          output: 'paid',
        },
      );
    }
    await ledger.record({
      path: `${STEP}/bridged:id:1`,
      stepId: 'coder',
      kind: 'acp-tool',
      output: {
        action: DONE,
        output: 'paid',
        ...output,
      },
      completedAt: new Date().toISOString(),
      effect: true,
    });
    const next = await load();
    next.actions.noteStarted(NEXT, 'other');
    return next;
  }

  it.each([
    false,
    true,
  ])('gives its result to one equal call (it has the mark too: %p)', async (hasMark) => {
    const ledger = await after({}, hasMark);
    const go = (): void => undefined;
    expect((await ledger.leftAction(callAt(NEXT), go))?.result?.output).toEqual({
      output: 'paid',
    });
    expect(
      await ledger.leftAction(
        {
          ...callAt(NEXT),
          nth: 1,
        },
        go,
      ),
    ).toBeUndefined();
  });

  it('has with it what the code of its tool did', async () => {
    const ledger = await after({});
    expect(
      ledger.actions.codeAt(
        {
          ...DONE,
        },
        true,
      ),
    ).toBe(`${STEP}/call:acp:bridged:id:1`);
  });

  it('gives nothing if the tool failed', async () => {
    const ledger = await after({
      error: true,
    });
    expect(ledger.outcomeOf(DONE, true)).toBeUndefined();
  });
});

describe('a round of a model that is taken up again', () => {
  const ROUND = '/code#0/agent:h#0/round#0';
  const EARLIER = '/code#0/agent:x#0/round#0/call:c-1';
  const DONE = {
    place: ROUND,
    call: 'pay',
    nth: 0,
    code: EARLIER,
  } as const;
  const PAID = {
    place: `${EARLIER}/send:h#0`,
    call: 'a',
  } as const;
  const next = about(`${ROUND}/call:c-3/send:h#0`);

  /** Its first call went on with what a tool of an earlier run had done. */
  function takenUp({ isDone }: { isDone: boolean }): LeftActions {
    const actions = actionsWith(DONE, PAID);
    if (isDone) {
      actions.noteFinished(DONE);
    }
    startAt(actions, '/code#0/agent:h#0');
    startAt(actions, next.place);
    actions.standAt(
      ROUND,
      new Set([
        'pay',
      ]),
    );
    return actions;
  }

  it('has what the tool of a call did that has its result', () => {
    expect(
      takenUp({
        isDone: true,
      }).find(next),
    ).toBeUndefined();
  });

  it('leaves that to be found if the call has no result', () => {
    expect(
      takenUp({
        isDone: false,
      }).find(next),
    ).toMatchObject(PAID);
  });

  it('leaves it to the call if that begins again', () => {
    const actions = takenUp({
      isDone: true,
    });
    actions.begin(DONE);
    expect(actions.find(next)).toMatchObject(PAID);
  });
});

describe('a call that waited for approval, next to an equal step that has its result', () => {
  const PAID = {
    place: '/code#0/pays:h#0/send:h#0',
    call: 'a',
  } as const;
  const own = {
    ...about('/code#0/pays:h#1/send:h#0'),
    asked: 'may a',
  };

  /** An earlier run asked at `place` whether the call `asked` may be made. */
  function waited(asked: string, place = own.place): LeftActions {
    const actions = actionsWith(PAID, {
      place,
      call: asked,
      isWaiting: true,
    });
    startAt(actions, '/code#0/pays:h#1');
    startAt(actions, own.place);
    actions.noteReplayed('/code#0/pays:h#0', 'h');
    return actions;
  }

  it('is made, as its step is where it was and the result is of the other one', () => {
    expect(waited('may a').find(own)).toBeUndefined();
    expect(waited('a').find(own)).toBeUndefined();
  });

  it('can be what the other step did if the question there was about another call', () => {
    // The code starts them in another order: this one may be the one that paid.
    expect(waited('may b').find(own)).toMatchObject(PAID);
    expect(waited('may a', '/code#0/pays:h#1/send:h#1').find(own)).toMatchObject(PAID);
  });
});

describe('what a person said about a call of an earlier run', () => {
  it('is on record in one piece with whose call that is', async () => {
    const storage = createInMemoryStorage();
    const store = createStepLedgerStore({
      storage,
    });
    const LEFT_THERE = {
      place: '/code#0/pays:h#0',
      call: 'a',
    } as const;
    const OWN = {
      place: '/code#0/pays:x#0',
      call: 'a',
    } as const;
    const first = new StepLedger({
      executionId: 'e',
      store,
      recovered: await store.load('e'),
    });
    await first.keepDone(
      {
        ...OWN,
        about: LEFT_THERE,
      },
      'paid',
    );
    // The host died before it wrote that `OWN` has the other one.
    const next = new StepLedger({
      executionId: 'e',
      store,
      recovered: await store.load('e'),
    });
    next.actions.add({
      ...LEFT_THERE,
      isEarlier: true,
    });
    startAt(next.actions, '/code#0/pays:x#1');
    expect(next.actions.find(about('/code#0/pays:x#1'))).toMatchObject(OWN);
    expect(next.ownResultOf(OWN)).toMatchObject({
      output: 'paid',
    });
    expect(next.actions.find(about('/code#0/pays:x#1'))).toBeUndefined();
  });
});

describe('a result that is given on from one session of an agent to the next', () => {
  quickLooks(5);
  const OF_FIRST = '/code#0/coder:m#0';
  const pays = (place: string, nth: number) => ({
    place,
    calls: [
      'pay',
    ],
    nth,
    isOfModel: true,
  });
  /** Where the code of the first or the second call of a session runs. */
  const codeIn = (step: string, nth: number): string => `${step}/call:acp:bridged:id:${nth}`;
  const sends = (step: string, nth: number) => about(`${codeIn(step, nth)}/send:h#0`);

  /** The first session paid. Each of `later` then begins on a host of its own, and has that result. */
  async function givenOn(later: ReadonlyArray<string>) {
    const store = createStepLedgerStore({
      storage: createInMemoryStorage(),
    });
    const load = async (step: string): Promise<StepLedger> => {
      const ledger = new StepLedger({
        executionId: 'e',
        store,
        recovered: await store.load('e'),
      });
      startAt(ledger.actions, step);
      return ledger;
    };
    const record = (ledger: StepLedger, step: string): Promise<unknown> =>
      ledger.record({
        path: `${step}/bridged:id:0`,
        stepId: 'coder',
        kind: 'acp-tool',
        output: {
          action: {
            place: step,
            call: 'pay',
            nth: 0,
          },
          output: 'paid',
        },
        completedAt: new Date().toISOString(),
        effect: true,
      });
    const first = await load(OF_FIRST);
    await first.keepDone(
      {
        place: sends(OF_FIRST, 0).place,
        call: 'a',
      },
      'paid',
    );
    await first.keepDone(
      {
        place: OF_FIRST,
        call: 'pay',
        nth: 0,
        code: codeIn(OF_FIRST, 0),
        isOfModel: true,
      },
      {
        output: 'paid',
      },
    );
    await record(first, OF_FIRST);
    let ledger = first;
    for (const step of later) {
      ledger = await load(step);
      const left = await ledger.leftAction(pays(step, 0), () => undefined);
      expect(left?.result?.output).toEqual({
        output: 'paid',
      });
      await record(ledger, step);
    }
    return {
      ledger,
      load,
    };
  }

  // Storage lists them by name, in whichever order they came.
  it.each([
    'x',
    'x y',
    'y x',
    'x y z',
    'z y x',
    'a x b',
    'z a y b',
  ])('has what the code did that paid, whichever session has it: %s', async (names) => {
    const later = names.split(' ').map((name) => `/code#0/coder:${name}#0`);
    const last = later.at(-1) ?? '';
    const { ledger, load } = await givenOn(later);
    const next = sends(last, 1);
    startAt(ledger.actions, next.place);
    expect(ledger.actions.find(next)).toBeUndefined();

    // The same for the session after them, once that has the result in turn.
    const step = '/code#0/coder:n#0';
    const after = await load(step);
    startAt(after.actions, sends(step, 1).place);
    expect(
      after.actions.codeAt(
        {
          place: last,
          call: 'pay',
          nth: 0,
        },
        true,
      ),
    ).toBe(codeIn(OF_FIRST, 0));
    await after.leftAction(pays(step, 0), () => undefined);
    expect(after.actions.find(sends(step, 1))).toBeUndefined();
  });

  it('leaves what the code did to be found while no session here has the result', async () => {
    const { load } = await givenOn([
      '/code#0/coder:x#0',
    ]);
    const step = '/code#0/coder:n#0';
    const after = await load(step);
    startAt(after.actions, sends(step, 1).place);
    expect(after.actions.find(sends(step, 1))).toMatchObject({
      place: sends(OF_FIRST, 0).place,
    });
  });
});
