/** The random scripts that `_two-hosts.ts` plays: what the hosts are sent, and which of them die when. */

import type { DeliveryMode } from '@noetic-tools/types';

//#region Types

export type StorageKind = 'none' | 'swap' | 'swapGuarded';
type Settle = 'continue' | 'restart' | 'abandon';

export type Action =
  | {
      kind: 'send';
      host: number;
      mode: DeliveryMode;
      asks: boolean;
    }
  | {
      kind: 'decide';
      host: number;
      mode: DeliveryMode;
      withText: boolean;
      denies: boolean;
      onlyFirst: boolean;
    }
  | {
      kind: 'settle';
      host: number;
      mode: DeliveryMode;
      withText: boolean;
      action: Settle;
    }
  | {
      /** A message sent before comes round again, with its id, as from a queue. */
      kind: 'redeliver';
      host: number;
      /** Which one, from 0 (the turn on record's, or else the oldest) up to 1. */
      which: number;
    }
  | {
      kind: 'wake';
      host: number;
      routine: boolean;
    }
  | {
      kind: 'kill';
      host: number;
      /** Whether the operation it dies in still lands. */
      lands: boolean;
    }
  | {
      kind: 'stick';
      /** Also when a host is about to resume the turn. */
      early?: true;
    }
  | {
      /** A fault that the driver has to report. No random script has it. */
      kind: 'lose';
      host: number;
    }
  | {
      /** Paths for the open graph of the turn. The second of two waits behind the first. */
      kind: 'add';
      host: number;
      count: 1 | 2;
      /** The first path fails until it is told to run again. */
      fails: boolean;
      /** The last addition comes again instead. */
      again: boolean;
      withText: boolean;
    }
  | {
      kind: 'close';
      host: number;
    }
  | {
      /** A decision about the paths that failed. */
      kind: 'path';
      host: number;
      action: 'allow' | 'deny' | 'output';
    };

/** What a message is sent with, in a script that varies it. */
/** An action that changes the open graph the turn runs. */
export type GraphChange = Extract<
  Action,
  {
    kind: 'add' | 'close' | 'path';
  }
>;

export interface MessageOptions {
  resourceId?: string;
  keptSteers?: 'drop';
}

export type ScriptStep = Action & {
  options?: MessageOptions;
  /** Storage operations that land before the action starts. */
  after: number;
  /** After those, it starts as soon as the turn rests and its host has given up the lease. */
  onceRested?: true;
};

export interface Script {
  readonly seed: number;
  readonly storage: StorageKind;
  readonly graceMs: number;
  /** The host whose storage operations wait while another host has any. */
  readonly slowHost?: number;
  readonly steps: ReadonlyArray<ScriptStep>;
  /** Messages differ in their options, and turns store their flow. */
  readonly isVaried?: true;
  /** The agent is a path of an open graph, which takes others. */
  readonly hasGraph?: true;
  /** Which of the requests to the model, from 1, never gets an answer. */
  readonly hangsAt?: number;
  /** The model first looks at each message, by a call whose id is always the same. */
  readonly repeatsIds?: true;
  /** The model reasons before each call and answer, and takes no reasoning that led to nothing. */
  readonly reasons?: true;
  /** Which of them the model refuses, so that its turn fails. */
  readonly failsAt?: number;
}

//#endregion

//#region Random numbers

const MODES = [
  'next-turn',
  'next-turn',
  'next-turn',
  'between-rounds',
  'next-item',
  'interrupt',
] as const satisfies ReadonlyArray<DeliveryMode>;

export type Random = () => number;

/** mulberry32: https://gist.github.com/tommyettinger/46a874533244883189143505d203312c */
export function randomFrom(seed: number): Random {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(random: Random, values: ReadonlyArray<T>): T {
  const value = values[Math.floor(random() * values.length)];
  if (value === undefined) {
    throw new Error('Nothing to pick from.');
  }
  return value;
}

/** Without `swap` nothing fences a second host, so such a script has one at a time. */
export function scriptOf(seed: number, storage: StorageKind): Script {
  const random = randomFrom(seed);
  const hosts = storage === 'none' ? 1 : 2;
  const nextStep = (): ScriptStep => {
    const host = Math.floor(random() * hosts);
    const mode = pick(random, MODES);
    const withText = random() < 0.7;
    const after = pick(
      random,
      [
        0,
        1,
        3,
        8,
        20,
        60,
        200,
      ],
    );
    const roll = random();
    if (roll < 0.35) {
      return {
        kind: 'send',
        host,
        mode,
        asks: random() < 0.4,
        after,
      };
    }
    if (roll < 0.65) {
      return {
        kind: 'decide',
        host,
        mode,
        withText,
        denies: random() < 0.2,
        onlyFirst: random() < 0.3,
        after,
      };
    }
    if (roll < 0.75) {
      return {
        kind: 'settle',
        host,
        mode,
        withText,
        action: pick(random, [
          'continue',
          'restart',
          'abandon',
        ]),
        after,
      };
    }
    if (roll < 0.82) {
      return {
        kind: 'stick',
        after,
      };
    }
    if (roll < 0.92) {
      return {
        kind: 'wake',
        host,
        routine: random() < 0.5,
        after,
      };
    }
    return {
      kind: 'kill',
      host,
      lands: random() < 0.5,
      after,
    };
  };
  const count = 4 + Math.floor(random() * 9);
  // Random steps alone hardly ever kill a host just as it goes on with a decided turn.
  const handover: ScriptStep[] =
    hosts === 2 && random() < 0.3
      ? [
          {
            kind: 'decide',
            host: 1,
            mode: pick(random, MODES),
            withText: true,
            denies: false,
            onlyFirst: false,
            after: 40 + Math.floor(random() * 60),
          },
          {
            kind: 'kill',
            host: 0,
            lands: random() < 0.5,
            after: 10 + Math.floor(random() * 110),
          },
        ]
      : [];
  const graceMs = pick(
    random,
    [
      0,
      50,
      500,
      5e3,
    ],
  );
  const steps: ScriptStep[] = [
    {
      kind: 'send',
      host: 0,
      mode: 'next-turn',
      asks: true,
      after: 0,
    },
    ...handover,
    ...Array.from(
      {
        length: count,
      },
      nextStep,
    ),
  ];
  return {
    seed,
    storage,
    graceMs,
    steps: withRedeliveries(random, steps, hosts),
  };
}

/**
 * `script` with a model that reasons, so that each history it is sent is checked for reasoning too.
 * That moves what happens when: a seed that found something without it stays without.
 */
export const reasoning = (script: Script): Script => ({
  ...script,
  reasons: true,
});

/** The same script, each message with options of its own. The seeds of the plain ones stay as they are. */
export function variedScriptOf(seed: number, storage: StorageKind): Script {
  const script = scriptOf(seed, storage);
  const random = randomFrom(seed ^ 0x2545f491);
  return {
    ...script,
    isVaried: true,
    steps: script.steps.map((step) => ({
      ...step,
      options: {
        ...pick<MessageOptions>(random, [
          {},
          {
            resourceId: 'r1',
          },
          {
            resourceId: 'r2',
          },
        ]),
        ...(random() < 0.3
          ? {
              keptSteers: 'drop' as const,
            }
          : {}),
      },
    })),
  };
}

/**
 * The varied script, with a model that refuses one of its first requests: that turn fails. A host
 * hardly ever dies between that and the start of what is kept behind it (one of 4,000 seeds on
 * `swap`, none on `swapGuarded`): `kept-behind-failed.test.ts` has that host die there every time.
 */
export function failingScriptOf(seed: number, storage: StorageKind): Script {
  const random = randomFrom(seed ^ 0x3c6ef372);
  return {
    ...variedScriptOf(seed, storage),
    failsAt: 1 + Math.floor(random() * 4),
  };
}

/**
 * A host dies as it goes on with a decided turn, some of whose calls it had run. That turn's message,
 * one kept behind it and an `interrupt` then come together to the other host: random steps alone
 * hardly ever do that.
 */
export function cutScriptOf(seed: number, storage: Exclude<StorageKind, 'none'>): Script {
  const random = randomFrom(seed ^ 0x6a09e667);
  const { graceMs: _graceMs, steps, ...script } = scriptOf(seed, storage);
  const next = {
    mode: 'next-turn',
    after: 0,
  } as const;
  const again = {
    kind: 'redeliver',
    host: 1,
    after: 0,
  } as const;
  const both: ScriptStep[] = [
    {
      ...again,
      which: 0,
    },
    {
      ...again,
      // The last one sent.
      which: 0.99,
    },
  ];
  return {
    ...script,
    // Longer than the first call runs, so that the host dies while its turn still waits for the other.
    graceMs: 500,
    steps: [
      {
        ...next,
        kind: 'send',
        host: 0,
        asks: true,
      },
      {
        ...next,
        kind: 'send',
        host: 1,
        asks: random() < 0.4,
        after: 60,
      },
      {
        ...next,
        kind: 'decide',
        host: 0,
        withText: false,
        denies: false,
        onlyFirst: random() < 0.7,
        after: 60,
      },
      {
        kind: 'kill',
        host: 0,
        lands: random() < 0.5,
        after: 5 + Math.floor(random() * 60),
      },
      ...(random() < 0.5 ? both : both.toReversed()),
      {
        ...next,
        kind: 'send',
        host: 1,
        mode: 'interrupt',
        asks: random() < 0.4,
      },
      ...steps.slice(1, 1 + Math.floor(random() * 4)),
    ],
  };
}

/**
 * What the thread kept behind a stuck turn opens on the host that abandons that. One of those messages
 * comes again there, and an `interrupt`, in either order: random steps alone hardly ever do that.
 */
export function keptAgainScriptOf(seed: number, storage: Exclude<StorageKind, 'none'>): Script {
  const random = randomFrom(seed ^ 0x510e527f);
  const upTo = (most: number): number => Math.floor(random() * (most + 1));
  const next = {
    kind: 'send',
    host: 1,
    mode: 'next-turn',
    after: 0,
  } as const;
  const count = 1 + upTo(2);
  const again = {
    kind: 'redeliver',
    host: 1,
    // Any of those kept: the first one sent has the stuck turn.
    which: (1 + upTo(count - 1) + 0.5) / (count + 1),
    after: upTo(3),
  } as const;
  const interrupt = {
    ...next,
    mode: 'interrupt',
    asks: random() < 0.4,
    after: upTo(3),
  } as const;
  const inOrder = random() < 0.7;
  const { steps, ...script } = scriptOf(seed, storage);
  return {
    ...script,
    steps: [
      {
        ...next,
        host: 0,
        asks: true,
      },
      {
        kind: 'stick',
        after: 200,
      },
      ...Array.from(
        {
          length: count,
        },
        () => ({
          ...next,
          asks: random() < 0.4,
        }),
      ),
      {
        kind: 'settle',
        host: 1,
        mode: 'next-turn',
        withText: false,
        action: 'abandon',
        after: 60,
      },
      {
        ...(inOrder ? again : interrupt),
        // The opening takes some operations.
        after: upTo(20),
      },
      inOrder ? interrupt : again,
      ...steps.slice(1, 1 + upTo(3)),
    ],
  };
}

/** Of a graph's script: rarely more than a thread, since that shows whose options are left over. */
function graphOptions(random: Random, dropOdds: number): MessageOptions {
  return {
    ...(random() < 0.5 && {
      resourceId: 'r1',
    }),
    ...(random() < dropOdds && {
      keptSteers: 'drop',
    }),
  };
}

function additionStep(random: Random): GraphChange & Pick<ScriptStep, 'options'> {
  return {
    kind: 'add',
    host: 0,
    count: random() < 0.5 ? 1 : 2,
    fails: random() < 0.6,
    again: random() < 0.2,
    withText: random() < 0.2,
    options: graphOptions(random, 0.4),
  };
}

function pathStep(random: Random): GraphChange & Pick<ScriptStep, 'options'> {
  return {
    kind: 'path',
    host: 0,
    action: pick(random, [
      'allow',
      'deny',
      'output',
    ]),
    options: graphOptions(random, 0.2),
  };
}

function graphChangeStep(random: Random, hosts: number): ScriptStep {
  const host = Math.floor(random() * hosts);
  const after = pick(
    random,
    [
      0,
      3,
      20,
      60,
      200,
    ],
  );
  const roll = random();
  if (roll < 0.6) {
    return {
      ...additionStep(random),
      host,
      after,
    };
  }
  if (roll < 0.9) {
    return {
      ...pathStep(random),
      host,
      after,
    };
  }
  return {
    kind: 'close',
    host,
    after,
    options: graphOptions(random, 0.2),
  };
}

/** The turn turns out to be stuck as a decision has it go on, and someone else restarts it. */
function restartAfterDecision(random: Random, hosts: number): ScriptStep[] {
  const from = {
    host: Math.floor(random() * hosts),
    mode: 'next-turn',
    withText: false,
  } as const;
  return [
    {
      ...from,
      kind: 'decide',
      denies: false,
      onlyFirst: random() < 0.5,
      after: 200,
      options: {
        resourceId: 'r1',
      },
    },
    {
      kind: 'stick',
      early: true,
      after: 1 + Math.floor(random() * 20),
      options: {},
    },
    {
      ...from,
      kind: 'settle',
      action: 'restart',
      after: Math.floor(random() * 60),
      options: {},
    },
  ];
}

/** The varied script on a flow with an open graph, with changes to that among its steps. */
export function graphScriptOf(seed: number, storage: StorageKind): Script {
  const script = variedScriptOf(seed, storage);
  const random = randomFrom(seed ^ 0x1b873593);
  const hosts = storage === 'none' ? 1 : 2;
  const steps: ScriptStep[] = script.steps.map((step) => ({
    ...step,
    options: graphOptions(random, 0.05),
  }));
  for (let i = 2 + Math.floor(random() * 5); i > 0; i--) {
    steps.splice(1 + Math.floor(random() * steps.length), 0, graphChangeStep(random, hosts));
  }
  if (random() < 0.3) {
    steps.splice(1, 0, ...restartAfterDecision(random, hosts));
  }
  return {
    ...script,
    hasGraph: true,
    steps,
  };
}

/** `steps`, half the time with messages delivered again, most often those of a turn that is gone. */
function withRedeliveries(random: Random, steps: ScriptStep[], hosts: number): ScriptStep[] {
  if (random() < 0.5) {
    return steps;
  }
  const again = (host: number, after: number): ScriptStep => ({
    kind: 'redeliver',
    host,
    which: random() < 0.5 ? 0 : random(),
    after,
  });
  const all = [
    ...steps,
  ];
  for (let i = 1 + Math.floor(random() * 3); i > 0; i--) {
    all.splice(
      1 + Math.floor(random() * all.length),
      0,
      again(Math.floor(random() * hosts), Math.floor(random() * 30)),
    );
  }
  if (random() < 0.5) {
    // A host dies in the first turn, another message gives that turn up, and its own comes back.
    const next = hosts - 1;
    all.splice(
      1,
      0,
      {
        kind: 'kill',
        host: 0,
        lands: random() < 0.5,
        after: Math.floor(random() * 60),
      },
      {
        kind: 'send',
        host: next,
        mode: pick(random, MODES),
        asks: random() < 0.4,
        after: Math.floor(random() * 10),
      },
      {
        ...again(next, Math.floor(random() * 20)),
      },
    );
  }
  return all;
}

//#endregion
